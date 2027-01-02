import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

import { openTestServer, runCli, token } from './test-server.mjs'

const server = await openTestServer(process.argv[2])
const { host } = server
const temp = await mkdtemp(path.join(tmpdir(), 'burrow-sqlite-'))

// Only keeps SQLite busy. Without a limit, it never ends.
const count = rows =>
  `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n${rows ? ` LIMIT ${rows}` : ''}) SELECT count(*) AS rows FROM n`
const ENDLESS = count()

const deploy = (target, slug, ...args) =>
  runCli(host, ['deploy', target, '--project', 'sqlite', '--slug', slug, ...args])
const manage = (command, slug, ...args) => runCli(host, [command, ...args, '--project', 'sqlite', '--slug', slug])
// Faster than the CLI, for steps that must land while a query runs.
const manageDirectly = (method, slug, resource, headers) =>
  fetch(`${host}/_deploy/sqlite/${slug}/${resource}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
  })
const rejectsWith = (promise, message, label) =>
  assert.rejects(promise, error => message.test(error.stderr) || assert.fail(error.stderr), label)

function buildDatabase(name, sql) {
  const file = path.join(temp, name)
  const db = new DatabaseSync(file)
  db.exec(sql)
  db.close()
  return file
}

async function writeSite(name, files) {
  const site = path.join(temp, name)
  await mkdir(site, { recursive: true })
  for (const [file, content] of Object.entries(files)) await writeFile(path.join(site, file), content)
  return site
}

async function post(slug, body, headers = {}) {
  const response = await fetch(`${host}/sqlite/${slug}/_burrow/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, ...(await response.json()) }
}

const query = (slug, sql, params) => post(slug, { sql, params })
const versionOf = async slug => (await (await fetch(`${host}/sqlite/${slug}/_burrow/sql`)).json()).version

// A restart can interrupt this cleanup and leave files for the daily sweep, so check before each one.
async function assertNoWorkingFiles() {
  for (let attempt = 0; (await server.listDir('.staging'))?.length && attempt < 50; attempt++) await delay(100)
  assert.deepEqual(await server.listDir('.staging'), [], 'A query left its working files behind')
}

let pulls = 0
async function pull(slug) {
  const file = path.join(temp, `pulled-${++pulls}.sqlite`)
  await manage('pull', slug, file, '--db')
  return file
}

const TASKS = `
  CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'open') STRICT;
  CREATE TABLE notes (task_id INTEGER NOT NULL REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED, body TEXT) STRICT;
  INSERT INTO tasks (title) VALUES ('one'), ('two'), ('three');
`
const tasksDatabase = buildDatabase('tasks.sqlite', TASKS)
const replacement = buildDatabase('replacement.sqlite', "CREATE TABLE other (x); INSERT INTO other VALUES ('new')")

const REPORT = `<!doctype html>
<title>Report</title>
<ul id="tasks"></ul>
<p id="error"></p>
<script src="${host}/_burrow/client.js"></script>
<script>
  let version
  async function load() {
    const { rows, version: current } = await burrow.sql('SELECT * FROM tasks ORDER BY id')
    version = current
    document.getElementById('tasks').replaceChildren(...rows.map(task => {
      const button = document.createElement('button')
      button.textContent = task.title + ': ' + task.status
      button.onclick = async () => {
        const { changes } = await burrow.sql('UPDATE tasks SET status = ? WHERE id = ? AND status = ?', ['done', task.id, task.status])
        if (!changes) document.getElementById('error').textContent = 'Someone else changed this.'
        await load()
      }
      return button
    }))
  }
  async function poll() {
    if ((await burrow.sqlVersion()) !== version) await load()
  }
  load().catch(error => { document.getElementById('error').textContent = error.code + ': ' + error.message })
</script>`

const browser = await chromium.launch()
try {
  const report = await writeSite('report', { 'index.html': REPORT })
  const plain = await writeSite('plain', { 'index.html': '<h1>plain</h1>', 'style.css': 'h1 { color: red }' })

  const reportUrl = await deploy(report, 'report', '--db', tasksDatabase, '--password', 'secret')
  assert.equal(reportUrl, `${host}/sqlite/report/`)
  const viewers = []
  for (let viewer = 0; viewer < 2; viewer++) {
    const page = await (await browser.newContext()).newPage()
    await page.goto(reportUrl)
    await page.getByLabel('Password').fill('secret')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'three: open' }).waitFor()
    viewers.push(page)
  }
  const [first, second] = viewers
  await first.getByRole('button', { name: 'two: open' }).click()
  await first.getByRole('button', { name: 'two: done' }).waitFor()
  await second.evaluate('poll()')
  await second.getByRole('button', { name: 'two: done' }).waitFor()

  const basic = { authorization: `Basic ${Buffer.from(':secret').toString('base64')}` }
  const agentEdit = await post('report', { sql: "UPDATE tasks SET status = 'blocked' WHERE id = 1" }, basic)
  assert.equal(agentEdit.changes, 1)
  // The page still shows the old status, so its own edit must not overwrite the agent's.
  await second.getByRole('button', { name: 'one: open' }).click()
  await second.getByRole('button', { name: 'one: blocked' }).waitFor()
  assert.equal(await second.locator('#error').textContent(), 'Someone else changed this.')

  const batch = await first.evaluate(() =>
    window.burrow.sql([
      { sql: 'INSERT INTO tasks (title) VALUES (:title) RETURNING id', params: { title: 'four' } },
      { sql: 'SELECT count(*) AS total FROM tasks' },
    ]),
  )
  assert.deepEqual(batch.results, [
    { rows: [{ id: 4 }], changes: 1 },
    { rows: [{ total: 4 }], changes: 0 },
  ])
  const burst = await first.evaluate(async () => {
    const calls = Array.from({ length: 50 }, (_, index) => window.burrow.sql('SELECT ? AS n', [index]))
    return (await Promise.all(calls)).map(result => result.rows[0].n)
  })
  assert.deepEqual(burst, [...Array(50).keys()], 'The client queues calls instead of overloading the server')
  const reused = await first.evaluate(async () => {
    const params = []
    const calls = [1, 2, 3].map(value => {
      params[0] = value
      return window.burrow.sql('SELECT ? AS n', params)
    })
    return (await Promise.all(calls)).map(result => result.rows[0].n)
  })
  assert.deepEqual(reused, [1, 2, 3], 'A waiting call picked up values from a later one')
  for (const [value, call] of [
    ['undefined', "burrow.sql('SELECT ? AS n', [undefined])"],
    ['undefined', "burrow.sql('SELECT ? AS n, ? AS m', [, 1])"],
    ['NaN', "burrow.sql([{ sql: 'SELECT 1' }, { sql: 'SELECT :params AS n', params: { params: NaN } }])"],
  ]) {
    await assert.rejects(
      first.evaluate(call),
      new RegExp(`burrow.sql cannot send ${value}`),
      `Would save null: ${call}`,
    )
  }
  const failure = await first.evaluate(() =>
    window.burrow.sql('SELECT nope').then(
      () => null,
      error => ({ status: error.status, code: error.code, message: error.message }),
    ),
  )
  assert.deepEqual(failure, { status: 400, code: 'SQL_ERROR', message: 'no such column: nope' })
  assert.equal(
    (await first.evaluate(() => window.burrow.sql('SELECT 1 AS one'))).rows[0].one,
    1,
    'A failed call blocked the next',
  )
  assert.match(await first.locator('[data-burrow-agent-note]').textContent(), /\/sqlite\/report\/_burrow\/sql/)
  const { error } = await (await fetch(`${reportUrl}_burrow/data`, { headers: basic })).json()
  assert.match(error, /\/sqlite\/report\/_burrow\/sql/, 'The JSON data API does not point agents to the database')

  const localPage = await browser.newPage()
  await localPage.goto(`file://${path.join(report, 'index.html')}`)
  await localPage.getByText('HOSTED_ONLY: burrow.sql works only on a page deployed with a database.').waitFor()

  await assertNoWorkingFiles()
  await server.restart()
  const afterRestart = await post('report', { sql: 'SELECT status FROM tasks ORDER BY id' }, basic)
  assert.deepEqual(
    afterRestart.rows.map(row => row.status),
    ['blocked', 'done', 'open', 'open'],
  )
  console.log('ok: a deployed page and its database serve several viewers and an agent, and survive a restart')

  await deploy(plain, 'values', '--db', tasksDatabase)
  await query('values', 'CREATE TABLE v (t TEXT, i INTEGER, r REAL, any)')
  const text = 'Ünïcödé 🐇 \u0000 "quoted" </script>'
  await query('values', 'INSERT INTO v VALUES (?, ?, ?, ?)', [text, 9007199254740991, 0.1, null])
  await query('values', 'INSERT INTO v VALUES (?, ?, ?, ?)', [5, true, 2, 1.5])
  assert.deepEqual((await query('values', 'SELECT * FROM v')).rows, [
    { t: text, i: 9007199254740991, r: 0.1, any: null },
    { t: '5', i: 1, r: 2, any: 1.5 },
  ])
  assert.deepEqual((await query('values', 'SELECT ?1 AS a, ?2 AS b, ?1 AS c', ['x', 'y'])).rows, [
    { a: 'x', b: 'y', c: 'x' },
  ])

  for (const [sql, changes] of [
    ["UPDATE tasks SET status = 'done'", 3],
    ["UPDATE tasks SET status = 'open' WHERE id = 99", 0],
    ['CREATE INDEX by_status ON tasks (status)', 0],
    ['DELETE FROM tasks WHERE id = 1', 1],
    ['PRAGMA user_version = 7', 0],
  ]) {
    const before = await versionOf('values')
    const result = await query('values', sql)
    assert.deepEqual([result.status, result.changes, result.rows], [200, changes, []], sql)
    assert.equal(result.version, await versionOf('values'))
    assert.equal(result.version === before, sql.endsWith('99'), `Only a change moves the version: ${sql}`)
  }
  assert.deepEqual((await query('values', 'PRAGMA user_version')).rows, [{ user_version: 7 }])
  assert.equal((await query('values', 'SELECT name FROM pragma_table_info(?)', ['tasks'])).rows.length, 3)

  for (const sql of [
    'CREATE VIRTUAL TABLE search USING fts5(title, content=tasks, content_rowid=id)',
    "INSERT INTO search(search) VALUES ('rebuild')",
    'CREATE VIRTUAL TABLE area USING rtree(id, x0, x1)',
    'INSERT INTO area VALUES (1, 2, 3)',
  ]) {
    assert.equal((await query('values', sql)).status, 200, sql)
  }
  const found = await query('values', 'SELECT rowid FROM search WHERE search MATCH ?', ['two'])
  assert.deepEqual(found.rows, [{ rowid: 2 }])
  console.log('ok: values, change counts, versions, and full-text search behave as documented')

  await deploy(plain, 'errors', '--db', tasksDatabase)
  const untouched = await versionOf('errors')
  const sqlError = [400, 'SQL_ERROR']
  const badRequest = [400, 'BAD_REQUEST']
  for (const [body, [status, code], message] of [
    [{ sql: 'SELEC 1' }, sqlError, /syntax error/],
    [{ sql: ' -- nothing' }, sqlError, /holds no statement/],
    [{ sql: 'SELECT 1; /* a */ ; -- b\n ; DELETE FROM tasks' }, sqlError, /one statement/],
    [{ sql: 'SELECT 1 \u0000; DELETE FROM tasks' }, sqlError, /one statement/],
    [{ sql: 'SELECT ? AS a, ? AS b', params: [1] }, sqlError, /more placeholders than params/],
    [{ sql: 'SELECT ? AS a' }, sqlError, /more placeholders than params/],
    [{ sql: 'SELECT ? AS a', params: [1, 2] }, sqlError, /fewer placeholders than params/],
    [{ sql: 'SELECT 1', params: Array(200_000).fill(1) }, sqlError, /fewer placeholders than params/],
    [{ sql: 'SELECT :a AS a, :b AS b', params: { a: 1, ':a': 2 } }, sqlError, /more placeholders than params/],
    [{ sql: 'SELECT ?1 AS a, ?2 AS b', params: { 1: 1, '?1': 2 } }, sqlError, /more placeholders than params/],
    [{ sql: 'SELECT :a AS a', params: { b: 1 } }, sqlError, /Unknown named parameter 'b'/],
    ['{"sql":"SELECT ? AS a","params":[9007199254740993]}', sqlError, /too large for JSON.*Send it as text/],
    ['{"sql":"SELECT ? AS a","params":[-1e999]}', sqlError, /too large for JSON/],
    [{ sql: 'SELECT ? AS a', params: [[1]] }, sqlError, /only strings, numbers, booleans, and null/],
    [{ sql: 'SELECT ? AS a', params: 'x' }, sqlError, /params must be an array/],
    [{ sql: 'SELECT 1 AS a, 2 AS a' }, sqlError, /Two result columns are named a/],
    [{ sql: "SELECT x'00' AS a" }, sqlError, /BLOB.*hex\(a\)/],
    [{ sql: 'SELECT 9007199254740992 AS a' }, sqlError, /CAST/],
    [{ sql: 'SELECT 1e999 AS a' }, sqlError, /infinite/],
    [{ sql: "ATTACH '/data/x.sqlite' AS x" }, sqlError, /ATTACH/],
    [{ sql: "VACUUM INTO '/tmp/x.sqlite'" }, sqlError, /./],
    [{ sql: 'COMMIT' }, sqlError, /already one transaction/],
    [{ sql: 'PRAGMA journal_mode = WAL' }, sqlError, /PRAGMA journal_mode is not allowed/],
    [{ sql: 'SELECT * FROM pragma_database_list' }, sqlError, /not allowed/],
    [{ sql: "SELECT load_extension('x')" }, sqlError, /not authorized/],
    [{ sql: "INSERT INTO tasks (title) VALUES ('one')" }, [409, 'SQL_CONSTRAINT'], /UNIQUE/],
    [{ sql: "INSERT INTO notes VALUES (99, 'x')" }, [409, 'SQL_CONSTRAINT'], /FOREIGN KEY/],
    [{}, badRequest, /statements/],
    ['null', badRequest, /statements/],
    [{ statements: [] }, badRequest, /statements/],
    ['{', [400, 'INVALID_JSON'], /Invalid JSON/],
    [{ sql: 'x'.repeat(1024 * 1024) }, [413, 'BODY_TOO_LARGE'], /1024 KiB/],
    [
      {
        statements: [{ sql: "UPDATE tasks SET status = 'lost'" }, { sql: 'DROP TABLE notes' }, { sql: 'SELECT nope' }],
      },
      sqlError,
      /^Statement 3: no such column: nope$/,
    ],
    [
      {
        statements: [
          { sql: 'CREATE TABLE loud (message)' },
          { sql: 'CREATE TRIGGER t BEFORE INSERT ON loud BEGIN SELECT RAISE(ABORT, new.message); END' },
          { sql: 'INSERT INTO loud SELECT hex(zeroblob(8000000))' },
        ],
      },
      [413, 'RESULT_TOO_LARGE'],
      /returned more than 10 MB/,
    ],
  ]) {
    const label = JSON.stringify(body).slice(0, 90)
    const result = await post('errors', body)
    assert.deepEqual([result.status, result.code], [status, code], `${label}: ${result.error}`)
    assert.match(result.error, message, label)
  }
  assert.equal(await versionOf('errors'), untouched)
  assert.deepEqual(
    await readFile(await pull('errors')),
    await readFile(tasksDatabase),
    'A failed request changed the file',
  )
  console.log('ok: rejected SQL explains itself and saves nothing')

  const endpoint = `${host}/sqlite/report/_burrow/sql`
  const json = { 'content-type': 'application/json' }
  const body = '{"sql":"SELECT 1 AS one"}'
  for (const [label, url, options, status] of [
    ['no password', endpoint, { method: 'POST', headers: json, body }, 401],
    ['no password for the version', endpoint, {}, 401],
    ['the password', endpoint, { method: 'POST', headers: { ...json, ...basic }, body }, 200],
    [
      'another site',
      endpoint,
      { method: 'POST', headers: { ...json, ...basic, 'sec-fetch-site': 'cross-site' }, body },
      403,
    ],
    ['a form', endpoint, { method: 'POST', headers: { ...basic, 'content-type': 'text/plain' }, body }, 415],
    ['the file itself', `${host}/sqlite/report/.data.sqlite`, { headers: basic }, 404],
    [
      'maintenance without a token',
      `${host}/_deploy/sqlite/report/maintenance`,
      { method: 'PUT', headers: basic },
      401,
    ],
    ['the list of deploys without a token', `${host}/_deploy`, { headers: basic }, 401],
  ]) {
    const response = await fetch(url, options)
    await response.body?.cancel()
    assert.equal(response.status, status, label)
  }
  await deploy(plain, 'none')
  const missing = await post('none', { sql: 'SELECT 1' })
  assert.deepEqual([missing.status, missing.code], [404, 'DATABASE_NOT_FOUND'])
  console.log('ok: only the password opens a database, and only a deploy token manages it')

  const wal = buildDatabase('wal.sqlite', `PRAGMA journal_mode = WAL; ${TASKS}`)
  const corrupt = path.join(temp, 'corrupt.sqlite')
  const large = buildDatabase(
    'large.sqlite',
    `${TASKS} CREATE TABLE f (d); INSERT INTO f VALUES (zeroblob(30000000)), (zeroblob(30000000))`,
  )
  const healthy = await readFile(
    buildDatabase(
      'healthy.sqlite',
      `${TASKS} CREATE TABLE f (d); INSERT INTO f SELECT i FROM (${ENDLESS.replace('FROM n)', 'FROM n LIMIT 9000)').replace('count(*) AS rows', 'i')})`,
    ),
  )
  await writeFile(corrupt, healthy.fill(7, 20_000, 60_000))
  const fake = path.join(temp, 'fake.sqlite')
  await writeFile(fake, 'not a database')
  const short = path.join(temp, 'short.sqlite')
  await writeFile(short, healthy.subarray(0, 50))
  const clash = await writeSite('clash', { 'index.html': 'x', '.burrow-upload.sqlite': 'x' })
  const inside = await writeSite('inside', { 'index.html': 'x' })
  await writeFile(path.join(inside, 'report.sqlite'), await readFile(tasksDatabase))
  const busyDatabase = buildDatabase('busy.sqlite', TASKS)
  await writeFile(`${busyDatabase}-journal`, 'unfinished')
  await deploy(plain, 'uploads', '--db', tasksDatabase)
  for (const [file, message, target = plain] of [
    [wal, /400.*WAL mode.*journal_mode=DELETE/],
    [corrupt, /400.*integrity check/],
    [large, /413.*larger than 50 MB/],
    [fake, /400.*not a SQLite database/],
    [short, /400.*not a SQLite database/],
    [tasksDatabase, /Rename .*\.burrow-upload\.sqlite/, clash],
    [tasksDatabase, /Rename .*\.burrow-upload\.sqlite/, path.join(clash, '.burrow-upload.sqlite')],
    [temp, /Not a file/],
    [path.join(inside, 'report.sqlite'), /viewers can download it/, inside],
    [path.join(inside, 'report.sqlite'), /viewers can download it/, path.join(inside, 'report.sqlite')],
    [busyDatabase, /Another program is changing/],
  ]) {
    await rejectsWith(deploy(target, 'uploads', '--replace', '--db', file), message, file)
    await rejectsWith(deploy(target, 'refused', '--db', file), message, file)
  }
  assert.equal((await fetch(`${host}/sqlite/refused/`)).status, 404)
  assert.equal((await query('uploads', 'SELECT count(*) AS n FROM tasks')).rows[0].n, 3)

  const smuggled = await writeSite('smuggled', { 'index.html': 'x', '.data.sqlite-journal': 'x' })
  await writeFile(path.join(smuggled, '.data.sqlite'), await readFile(tasksDatabase))
  await mkdir(path.join(smuggled, '.data.sqlite.backups'))
  await writeFile(path.join(smuggled, '.data.sqlite.backups', 'planted.sqlite'), 'x')
  // macOS tar adds ._ files, which the server never serves.
  const listDeploy = async slug => (await server.listDir(`sqlite/${slug}`)).filter(name => !name.startsWith('._'))
  await deploy(smuggled, 'smuggled')
  assert.deepEqual(await listDeploy('smuggled'), ['.meta.json', 'index.html'])
  await deploy(smuggled, 'smuggled-db', '--db', replacement)
  assert.deepEqual(await listDeploy('smuggled-db'), ['.data.sqlite', '.meta.json', 'index.html'])
  assert.deepEqual((await query('smuggled-db', 'SELECT * FROM other')).rows, [{ x: 'new' }])
  // Archiving this database takes far longer than archiving the page beside it.
  const big = buildDatabase(
    'big.sqlite',
    `${TASKS} CREATE TABLE f (d); INSERT INTO f VALUES (randomblob(20000000)), (randomblob(20000000))`,
  )
  assert.match(await (await fetch(await deploy(plain, 'big', '--db', big))).text(), /plain/)
  assert.equal((await query('big', "UPDATE tasks SET status = 'done'")).changes, 3)
  const single = await deploy(path.join(plain, 'style.css'), 'single', '--db', tasksDatabase)
  assert.equal((await fetch(single)).status, 200)
  assert.equal((await query('single', 'SELECT 1 AS one')).rows[0].one, 1)
  console.log('ok: only a sound, separate, finished database is accepted')

  await deploy(report, 'cycle', '--db', tasksDatabase, '--password', 'secret')
  const cycle = (sql, params) => post('cycle', { sql, params }, basic)
  await cycle("UPDATE tasks SET status = 'live' WHERE id = 1")
  const liveVersion = (await cycle('SELECT 1')).version
  await deploy(plain, 'cycle', '--replace')
  assert.match(await (await fetch(`${host}/sqlite/cycle/`, { headers: basic })).text(), /plain/)
  assert.equal((await cycle('SELECT status FROM tasks WHERE id = 1')).rows[0].status, 'live')
  assert.equal((await cycle('SELECT 1')).version, liveVersion, 'A new page keeps the database and its version')

  const pullAdvice = file => runCli(host, ['pull', file, '--db', '--project', 'sqlite', '--slug', 'cycle'], 'stderr')
  const early = path.join(temp, 'early.sqlite')
  assert.match(await pullAdvice(early), /burrow maintenance on, pull again/)
  const replace = file => deploy(plain, 'cycle', '--replace', '--db', file)
  const refusal = /409.*burrow maintenance on.*burrow pull --db/
  await rejectsWith(replace(replacement), refusal, 'Replaced a live database without maintenance')
  assert.match(await manage('maintenance', 'cycle', 'on'), /Maintenance is on/)
  await rejectsWith(replace(early), refusal, 'Accepted a copy that was pulled before maintenance')
  await rejectsWith(manage('pull', 'cycle', early, '--db'), /already exists.*--force/)
  // Behind a proxy, the server can finish sending a download that never reaches the client.
  const unsaved = await manageDirectly('GET', 'cycle', 'db')
  await unsaved.arrayBuffer()
  await rejectsWith(replace(early), refusal, 'A pull that saved nothing unlocked the database')
  assert.equal(await pullAdvice(path.join(temp, 'ignored')), '', 'Asked for another pull during maintenance')
  await manage('maintenance', 'cycle', 'off')
  await manage('maintenance', 'cycle', 'on')
  await rejectsWith(replace(replacement), refusal, 'An earlier maintenance still counted')
  const stamp = { 'x-burrow-maintenance': unsaved.headers.get('x-burrow-maintenance') }
  assert.equal((await manageDirectly('PUT', 'cycle', 'pulled', stamp)).status, 409)
  assert.equal((await manageDirectly('PUT', 'cycle', 'pulled')).status, 409)
  await rejectsWith(replace(early), refusal, 'A download from an earlier maintenance unlocked the database')
  const pulled = await pull('cycle')
  const copy = new DatabaseSync(pulled, { readOnly: true })
  assert.equal(copy.prepare('SELECT status FROM tasks WHERE id = 1').get().status, 'live')
  copy.close()
  // Turning on what is already on must not forget the pull.
  await manage('maintenance', 'cycle', 'on')
  await replace(replacement)
  assert.deepEqual((await cycle('SELECT * FROM other')).rows, [{ x: 'new' }])
  assert.notEqual((await cycle('SELECT 1')).version, liveVersion)
  await rejectsWith(replace(replacement), refusal, 'One maintenance allowed two replacements')

  const backups = (await manage('backups', 'cycle')).split('\n').map(line => line.split('  ')[0])
  assert.equal(backups.length, 2)
  assert(backups.every(name => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z-replace-[0-9a-f]{8}\.sqlite$/.test(name)))
  const restored = path.join(temp, 'restored.sqlite')
  await manage('pull', 'cycle', restored, '--backup', backups[0])
  assert.deepEqual(await readFile(restored), await readFile(pulled))
  await manage('pull', 'cycle', restored, '--db', '--force')
  assert.deepEqual(await readFile(restored), await readFile(replacement))
  const rival = path.join(temp, 'rival.sqlite')
  const rivals = await Promise.allSettled([1, 2].map(() => manage('pull', 'cycle', rival, '--db')))
  assert.deepEqual(rivals.map(result => result.status).sort(), ['fulfilled', 'rejected'], 'One pull replaced the other')
  assert.deepEqual(await readFile(rival), await readFile(replacement))
  assert.deepEqual(
    (await readdir(temp)).filter(name => name.endsWith('.partial')),
    [],
  )
  await writeFile(`${restored}-wal`, 'unfinished')
  await rejectsWith(manage('pull', 'cycle', restored, '--db', '--force'), /-wal belongs to another database/)
  await rm(restored)
  await rejectsWith(manage('pull', 'cycle', restored, '--db'), /-wal belongs to another database/)
  await rejectsWith(manage('pull', 'cycle', path.join(temp, 'json')), /has no JSON data; pass --db/)
  await rejectsWith(manage('pull', 'none', path.join(temp, 'nothing'), '--db'), /has no database/)
  console.log('ok: a new page keeps the live database, and replacing it needs maintenance and a fresh pull')

  const notes = await deploy(await writeSite('notes', { 'notes.md': '# Notes', 'a.css': '' }), 'notes')
  const mixed = await writeSite('mixed', {
    'index.html':
      '<title>Q4 &amp;\n beyond\u001b[2J</title><script id="burrow-config" type="application/json">{"singletons":["note"]}</script>',
    'style.css': 'p {}',
  })
  await deploy(mixed, 'mixed', '--db', tasksDatabase, '--password', 'secret')
  const mixedUrl = `${host}/sqlite/mixed`
  const saveNote = text =>
    fetch(`${mixedUrl}/_burrow/data/singletons/note`, {
      method: 'PATCH',
      headers: { ...json, ...basic },
      body: JSON.stringify({ text }),
    })
  assert.equal((await saveNote('kept')).status, 200)
  const slowSignIn = http.request(`${mixedUrl}/`, { method: 'POST' })
  const signInAnswer = once(slowSignIn, 'response')
  slowSignIn.write('password=')
  await delay(200)
  await manage('maintenance', 'mixed', 'on')
  slowSignIn.end('secret')
  assert.equal((await signInAnswer)[0].resume().statusCode, 503, 'Signed in during maintenance')
  const notice = await fetch(`${mixedUrl}/`, { headers: { accept: 'text/html' } })
  assert.equal(notice.status, 503)
  assert.match(await notice.text(), /This page is being updated/)
  for (const [url, options] of [
    ['/style.css', { headers: basic }],
    ['/', { method: 'POST', body: new URLSearchParams({ password: 'secret' }) }],
    ['/_burrow/data', { headers: basic }],
    ['/_burrow/sql', { headers: basic }],
  ]) {
    const response = await fetch(mixedUrl + url, options)
    const answer = await response.text()
    assert.equal(response.status, 503, url)
    if (url.startsWith('/_burrow')) assert.equal(JSON.parse(answer).code, 'MAINTENANCE')
  }
  assert.equal((await saveNote('lost')).status, 503)
  assert.equal((await post('mixed', { sql: 'DELETE FROM tasks' }, basic)).code, 'MAINTENANCE')
  const jsonCopy = path.join(temp, 'mixed.json')
  await manage('pull', 'mixed', jsonCopy)
  assert.equal(JSON.parse(await readFile(jsonCopy)).data.note.text, 'kept')

  await server.writeText('sqlite/none/.meta.json', '{')
  const rows = (await runCli(host, ['list'])).split('\n').map(line => line.split(/ {2,}/))
  const date = /^\d{4}-\d\d-\d\d$/
  const [url, title, deployed, expires, ...settings] = rows[1]
  assert.deepEqual([url, title], [`${mixedUrl}/`, 'Q4 & beyond [2J'], 'The newest deploy is not first')
  assert(date.test(deployed) && date.test(expires) && deployed < expires)
  assert.deepEqual(settings, ['yes', 'JSON, SQL', 'in maintenance'])
  const listed = rows.map(row => row[0]).filter(link => link.startsWith(`${host}/sqlite/`))
  assert(
    listed.includes(single) && listed.includes(`${notes}notes.md`),
    'A deploy without an index page has a dead link',
  )
  const slugs = await server.listDir('sqlite')
  assert.deepEqual(listed.map(link => link.split('/')[4]).sort(), slugs.toSpliced(slugs.indexOf('none'), 1))
  assert.doesNotMatch(await (await manageDirectly('GET', 'mixed', 'info')).text(), /secret/)
  assert.equal(await manage('maintenance', 'mixed', 'off'), 'Maintenance is off.')
  const styles = await fetch(`${mixedUrl}/style.css`, { headers: basic })
  assert.equal(styles.status, 200, 'A proxy kept the maintenance answer')
  await rejectsWith(manage('maintenance', 'mixed', 'maybe'), /burrow maintenance on or burrow maintenance off/)

  await post('mixed', { sql: "UPDATE tasks SET status = 'kept'" }, basic)
  await deploy(mixed, 'mixed', '--replace', '--reset-data')
  const note = await fetch(`${mixedUrl}/_burrow/data/singletons/note`, { headers: basic })
  assert.deepEqual(await note.json(), {})
  assert.equal((await post('mixed', { sql: 'SELECT status FROM tasks' }, basic)).rows[0].status, 'kept')
  const kinds = (await manage('backups', 'mixed')).split('\n').map(line => /-(\w+)-\w+(\.\w+) /.exec(line).slice(1))
  assert.deepEqual(kinds.sort(), [
    ['replace', '.sqlite'],
    ['reset', '.json'],
  ])
  const details = Object.fromEntries((await manage('info', 'mixed')).split('\n').map(line => line.split(/ {2,}/)))
  assert.deepEqual([details.Maintenance, details.Password, details.Backups], ['off', 'yes', '2'])
  for (const [kind, key] of [
    ['JSON data', 'note'],
    ['SQL', 'version'],
  ]) {
    const response = await fetch(details[kind].split(' (')[0], { headers: basic })
    assert.deepEqual(Object.keys(await response.json()), [key], `The ${kind} link is wrong`)
  }
  console.log('ok: maintenance closes pages, files, sign-in, and both data APIs, and nothing is lost')
  console.log('ok: list and info show every sound deploy, its settings and data, and links that open')

  await deploy(plain, 'races', '--db', tasksDatabase)
  await query('races', 'CREATE TABLE counter (n INTEGER)')
  await query('races', 'INSERT INTO counter VALUES (0)')
  const increments = await Promise.all(
    Array.from({ length: 20 }, async () => {
      for (;;) {
        const result = await query('races', 'UPDATE counter SET n = n + 1')
        // On a slow host, some wait too long. That must save nothing, so trying again cannot count twice.
        if (result.code !== 'SQL_BUSY') return result
      }
    }),
  )
  assert.equal(new Set(increments.map(result => result.version)).size, 20)
  assert.equal((await query('races', 'SELECT n FROM counter')).rows[0].n, 20, 'Lost an update')

  const slowUpdate = () =>
    post('races', { statements: [{ sql: count(4_000_000) }, { sql: 'UPDATE counter SET n = n + 100' }] })
  const readCounter = async () => (await query('races', 'SELECT n FROM counter')).rows[0].n
  let slow = slowUpdate()
  await delay(200)
  await deploy(report, 'races', '--replace')
  assert.equal((await slow).status, 200, 'A new page must not interrupt a running query')
  assert.equal(await readCounter(), 120, 'A query that was running during a page deploy was lost')

  const setMaintenance = async method =>
    assert.equal((await manageDirectly(method, 'races', 'maintenance')).status, 200)
  slow = slowUpdate()
  await delay(200)
  await setMaintenance('PUT')
  assert.equal((await slow).code, 'MAINTENANCE')
  await setMaintenance('DELETE')
  slow = slowUpdate()
  await delay(200)
  await setMaintenance('PUT')
  await setMaintenance('DELETE')
  assert.equal((await slow).code, 'DATABASE_CHANGED')
  assert.equal(await readCounter(), 120, 'A query from before maintenance was saved')
  console.log('ok: overlapping queries, deploys, and maintenance never lose or invent a change')

  await deploy(plain, 'limits', '--db', tasksDatabase)
  const started = Date.now()
  const endless = query('limits', ENDLESS)
  await delay(1500)
  const waitingEdit = query('limits', "UPDATE tasks SET status = 'late'")
  const waitingRead = query('limits', 'SELECT count(*) AS n FROM tasks')
  const otherDeploys = Date.now()
  assert.equal((await query('races', 'SELECT 1 AS one')).status, 200)
  assert.equal((await fetch(`${host}/sqlite/limits/`)).status, 200)
  assert(Date.now() - otherDeploys < 2000, 'One deploy blocked the others')
  // The database is replaced while two requests wait for the endless one.
  await manageDirectly('PUT', 'limits', 'maintenance')
  const download = await manageDirectly('GET', 'limits', 'db')
  await download.arrayBuffer()
  const confirmation = { 'x-burrow-maintenance': download.headers.get('x-burrow-maintenance') }
  assert.equal((await manageDirectly('PUT', 'limits', 'pulled', confirmation)).status, 200)
  await deploy(plain, 'limits', '--replace', '--db', tasksDatabase)
  const unlimited = await versionOf('limits')
  assert.equal((await endless).code, 'SQL_TIMEOUT')
  assert(Date.now() - started < 7000)
  const [edit, read] = await Promise.all([waitingEdit, waitingRead])
  assert.equal(edit.code, 'DATABASE_CHANGED', 'An edit for the old database reached the new one')
  assert.deepEqual([read.rows, read.version], [[{ n: 3 }], unlimited])

  // One query runs, one waits for it, and one waits too long. The checks below run beside them.
  await deploy(plain, 'crowd', '--db', tasksDatabase)
  const crowd = Promise.all(
    [ENDLESS, ENDLESS, 'SELECT 1'].map(async (sql, index) => {
      await delay(index * 500)
      return (await query('crowd', sql)).code
    }),
  )
  const heavy = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 3000)`
  for (const [sql, status, code] of [
    [`${heavy} SELECT hex(zeroblob(5000)) AS x FROM n`, 413, 'RESULT_TOO_LARGE'],
    [
      `${heavy}, big AS (SELECT randomblob(1000000) AS b FROM n) INSERT INTO notes SELECT 1, hex(b) FROM big`,
      413,
      'DATABASE_TOO_LARGE',
    ],
    // macOS has no /proc, so only Linux can stop this one before the time limit.
    ...(process.platform === 'darwin' && server.isLocal
      ? []
      : [
          [
            `${heavy} SELECT length(group_concat(b)) AS n FROM (SELECT randomblob(1000000) AS b, i FROM n ORDER BY b)`,
            413,
            'SQL_OUT_OF_MEMORY',
          ],
        ]),
  ]) {
    const result = await query('limits', sql)
    assert.deepEqual([result.status, result.code], [status, code], `${sql}: ${result.error}`)
  }
  assert.deepEqual(await crowd, ['SQL_TIMEOUT', 'SQL_TIMEOUT', 'SQL_BUSY'])
  const flood = await Promise.all(
    Array.from({ length: 60 }, async () => {
      const sent = Date.now()
      const { status } = await query('limits', 'SELECT 1')
      // On a slow host, some of the accepted requests wait too long. The others are refused at once.
      return { status, isAccepted: status === 200 || Date.now() - sent > 2000 }
    }),
  )
  assert.deepEqual(new Set(flood.map(answer => answer.status)), new Set([200, 503]))
  assert(flood.filter(answer => answer.isAccepted).length >= 32)
  assert.equal(await versionOf('limits'), unlimited)
  assert.deepEqual(await readFile(await pull('limits')), await readFile(tasksDatabase))
  const almost = await query('limits', `${heavy} SELECT hex(zeroblob(1600)) AS x FROM n`)
  assert.equal(almost.rows.length, 3000)
  console.log('ok: a runaway query stops at its limit, saves nothing, and leaves other deploys responsive')

  await deploy(plain, 'fleeting', '--db', tasksDatabase, '--expires', '0.00002')
  const oldVersion = await versionOf('fleeting')
  await delay(2500)
  await assertNoWorkingFiles()
  await server.restart()
  assert.equal((await query('fleeting', 'SELECT 1')).code, 'DEPLOY_NOT_FOUND')
  assert.equal(await server.listDir('sqlite/fleeting'), null)
  await deploy(plain, 'fleeting', '--db', replacement)
  assert.notEqual(await versionOf('fleeting'), oldVersion)
  await assertNoWorkingFiles()
  console.log('ok: a database expires with its deploy, and queries clean up after themselves')
} finally {
  await browser.close()
  await server.close()
  await rm(temp, { recursive: true, force: true })
}
