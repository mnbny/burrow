// Kills the server, or makes one file operation fail, at every step of each change to a deploy. The deploy must end
// up as it was before the change or as it is after it, and never as a mix. Also covers storage that keeps failing.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { freePort, runCli, token } from './test-server.mjs'

const serverBundle = fileURLToPath(new URL('../../server/server.bundle.mjs', import.meta.url))
const headers = {
  authorization: `Basic ${Buffer.from(':secret').toString('base64')}`,
  'content-type': 'application/json',
}

// Loaded into the server process. Right before its nth change to the file system, the server dies or the call fails.
const FAULT_HOOK = `
import fs from 'node:fs'
const { FAULT, FAULT_AT, FAULT_MARKER } = process.env
let left = Number(FAULT_AT)
const calls = ['renameSync', 'rmSync', 'linkSync', 'writeFileSync', ...(FAULT === 'crash' ? ['rm'] : [])]
const { writeFileSync } = fs
for (const name of calls) {
  const real = fs[name]
  fs[name] = (...args) => {
    if (--left === 0) {
      writeFileSync(FAULT_MARKER, '')
      if (FAULT === 'crash') process.kill(process.pid, 'SIGKILL')
      throw new Error('injected failure')
    }
    return real(...args)
  }
}
`

// Loaded into the server process. Calls fail for as long as they match the pattern in the BROKEN file. The hourly sweep
// runs every half second.
const BROKEN_HOOK = `
import fs from 'node:fs'
const { renameSync, readFileSync, existsSync, statSync } = fs
const isBroken = (...call) =>
  existsSync(process.env.BROKEN) && new RegExp(readFileSync(process.env.BROKEN, 'utf8')).test(call.join(' '))
fs.renameSync = (from, to) => {
  if (isBroken('rename', from, to)) throw new Error('injected failure')
  renameSync(from, to)
}
fs.statSync = (file, options) => {
  if (isBroken('stat', file)) throw new Error('injected failure')
  return statSync(file, options)
}
fs.existsSync = file => !isBroken('stat', file) && existsSync(file)
const real = setTimeout
globalThis.setTimeout = (run, ms, ...rest) => real(run, ms === 3_600_000 ? 500 : ms, ...rest)
`

const temp = await mkdtemp(path.join(tmpdir(), 'burrow-crash-'))
const hook = path.join(temp, 'hook.mjs')
const brokenHook = path.join(temp, 'broken-hook.mjs')
const servers = new Set()

function buildDatabase(name) {
  const file = path.join(temp, `${name}.sqlite`)
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE info (name TEXT); INSERT INTO info VALUES ('${name}')`)
  db.close()
  return file
}

const databases = { first: buildDatabase('first'), second: buildDatabase('second') }
const sites = { first: path.join(temp, 'first'), second: path.join(temp, 'second') }

function openHost(port, dataDir) {
  const host = `http://127.0.0.1:${port}`
  const root = `${host}/crash/site/`
  let server

  return {
    root,
    async start(env = {}) {
      const child = spawn(process.execPath, [serverBundle], {
        env: { ...process.env, DATA_DIR: dataDir, DEPLOY_TOKENS: token, PORT: String(port), ...env },
        stdio: 'ignore',
      })
      server = { child, exited: new Promise(resolve => child.once('exit', resolve)) }
      servers.add(child)
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await fetch(`${host}/`).catch(() => null)
        await response?.body?.cancel()
        if (response?.status === 404) return
        await delay(50)
      }
      assert.fail('Server never became ready')
    },
    async stop() {
      server.child.kill('SIGKILL')
      await server.exited
      servers.delete(server.child)
    },
    deploy: (site, ...args) => runCli(host, ['deploy', site, '--project', 'crash', '--slug', 'site', ...args]),
    manage: (command, ...args) => runCli(host, [command, ...args, '--project', 'crash', '--slug', 'site']),
    async sql(statement) {
      const response = await fetch(`${root}_burrow/sql`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sql: statement }),
      })
      return { status: response.status, ...(await response.json()) }
    },
    async saveNote(text) {
      const body = JSON.stringify({ text })
      const response = await fetch(`${root}_burrow/data/singletons/note`, { method: 'PATCH', headers, body })
      assert.equal(response.status, 200)
    },
    async readState(context) {
      const isInMaintenance = (await fetch(root, { headers })).status === 503
      if (isInMaintenance) await this.manage('maintenance', 'off')
      const page = await fetch(root, { headers })
      assert.equal(page.status, 200, `The deploy is gone after a ${context}`)
      assert.equal((await fetch(root)).status, 401, `The password is gone after a ${context}`)
      const { rows } = await this.sql('SELECT name FROM info')
      return {
        page: /<h1>(\w+)/.exec(await page.text())[1],
        note: (await (await fetch(`${root}_burrow/data`, { headers })).json()).note.text,
        database: rows[0].name,
      }
    },
    async countBackups() {
      const lines = (await this.manage('backups')).split('\n')
      return ['.json', '.sqlite'].map(extension => lines.filter(line => line.includes(extension)).length)
    },
  }
}

const start = { page: 'first', note: 'saved', database: 'edited' }
const changes = {
  'a new page': {
    act: host => host.deploy(sites.second, '--replace'),
    result: { ...start, page: 'second' },
    addsBackup: true,
  },
  'a new page and database': {
    // Maintenance and a pull are what let a deploy replace a live database.
    async prepare(host, dir) {
      await host.manage('maintenance', 'on')
      await host.manage('pull', '--db', path.join(dir, 'pulled.sqlite'))
    },
    act: host => host.deploy(sites.second, '--replace', '--db', databases.second),
    result: { ...start, page: 'second', database: 'second' },
    addsBackup: true,
  },
  'a SQL edit': {
    act: host => host.sql("UPDATE info SET name = 'after'"),
    result: { ...start, database: 'after' },
    addsBackup: false,
  },
}

async function testChange(name, fault) {
  const port = await freePort()
  const { act, prepare, result, addsBackup } = changes[name]
  const dir = path.join(temp, `${port}`)
  const baseline = path.join(dir, 'baseline')
  await mkdir(baseline, { recursive: true })

  // A protected deploy with one backup of each kind, and a saved edit in both kinds of data.
  const original = openHost(port, baseline)
  await original.start()
  await original.deploy(sites.first, '--password', 'secret', '--db', databases.first)
  await original.deploy(sites.first, '--replace')
  await original.saveNote(start.note)
  assert.equal((await original.sql(`UPDATE info SET name = '${start.database}'`)).changes, 1)
  await prepare?.(original, dir)
  await original.stop()

  const outcomes = new Set()
  for (let step = 1; ; step++) {
    const context = `${fault} at step ${step} of ${name}`
    const marker = path.join(dir, `marker-${step}`)
    const dataDir = path.join(dir, `data-${step}`)
    await cp(baseline, dataDir, { recursive: true })
    // The sweep judges leftovers by age, so a stranded old deploy looks like garbage.
    const old = new Date(Date.now() - 3 * 86_400_000)
    await utimes(path.join(dataDir, 'crash', 'site'), old, old)

    const host = openHost(port, dataDir)
    await host.start({
      FAULT: fault,
      FAULT_AT: String(step),
      FAULT_MARKER: marker,
      NODE_OPTIONS: `--import=${pathToFileURL(hook)}`,
    })
    await act(host).catch(() => {})
    const isFaulty = existsSync(marker)
    // Without a restart, a fault that the change never reached would hit the checks below.
    if (fault === 'crash' || !isFaulty) {
      await host.stop()
      await host.start()
    }

    const state = await host.readState(context)
    const isChanged = JSON.stringify(state) === JSON.stringify(result)
    assert.deepEqual(state, isChanged ? result : start, `Half a change was left after a ${context}`)
    outcomes.add(isChanged)
    const expected = isChanged && addsBackup ? 2 : 1
    if (fault === 'crash') {
      assert.deepEqual(await host.countBackups(), [expected, expected], `Lost a backup after a ${context}`)
    }

    await host.deploy(sites.second, '--replace')
    assert.deepEqual(await host.countBackups(), [expected + 1, expected + 1], `Lost a backup after a ${context}`)
    const parked = await readdir(path.join(dataDir, '.replacing', 'crash')).catch(() => [])
    assert.deepEqual(parked, [], `Left an old deploy behind after a ${context}`)
    await host.stop()
    // Past the last step, the change finished without a fault.
    if (!isFaulty) break
  }
  assert.equal(outcomes.size, 2, `No ${fault} left ${name} both undone and done`)
  console.log(`ok: a ${fault} at any step of ${name} leaves the deploy as it was before or as it is after`)
}

async function testBrokenStorage() {
  const dir = path.join(temp, 'broken')
  await mkdir(dir)
  const broken = path.join(dir, 'pattern')
  const host = openHost(await freePort(), path.join(dir, 'data'))
  const start = () => host.start({ BROKEN: broken, NODE_OPTIONS: `--import=${pathToFileURL(brokenHook)}` })
  const statusNow = async () => (await fetch(host.root, { headers })).status
  await start()
  await host.deploy(sites.first, '--password', 'secret', '--db', databases.first, '--expires', '0')
  await host.saveNote('saved')
  await host.sql("UPDATE info SET name = 'edited'")

  // Neither the new deploy nor the old one can take the live place, so the page is offline until storage recovers.
  await writeFile(broken, '^rename \\S* \\S*/data/crash/site$')
  await assert.rejects(host.deploy(sites.second, '--replace'))
  assert.equal(await statusNow(), 404)
  await assert.rejects(host.deploy(sites.second), 'Another deploy took the place of the parked one')
  await rm(broken)
  await host.deploy(sites.second, '--replace')
  const state = { page: 'second', note: 'saved', database: 'edited' }
  assert.deepEqual(await host.readState('half-failed replacement'), state)
  assert.deepEqual(await host.countBackups(), [1, 1])

  // The new deploy is live, but the old one cannot be cleaned up before the new one expires.
  await writeFile(broken, '^rename \\S*/\\.replacing/')
  await host.deploy(sites.first, '--replace', '--expires', '0.00001')
  await writeFile(broken, '^(rename|stat) \\S*/\\.replacing/')
  await delay(2000)
  assert.equal(await statusNow(), 200, 'The deploy expired before the one that it replaced was cleaned up')
  await rm(broken)
  for (let attempt = 0; (await statusNow()) === 200 && attempt < 50; attempt++) await delay(100)
  assert.equal(await statusNow(), 404)
  await host.stop()
  await start()
  assert.equal(await statusNow(), 404, 'An expired deploy brought back the one that it replaced')
  await host.stop()
  console.log('ok: storage that keeps failing never loses a deploy, mixes two, or brings one back')
}

try {
  await writeFile(hook, FAULT_HOOK)
  await writeFile(brokenHook, BROKEN_HOOK)
  for (const [name, site] of Object.entries(sites)) {
    await mkdir(site)
    await writeFile(
      path.join(site, 'index.html'),
      `<h1>${name}</h1><script id="burrow-config" type="application/json">{"singletons":["note"]}</script>`,
    )
  }
  const tests = Object.keys(changes).flatMap(name => ['crash', 'failure'].map(fault => [name, fault]))
  await Promise.all([testBrokenStorage(), ...tests.map(([name, fault]) => testChange(name, fault))])
} finally {
  for (const child of servers) child.kill('SIGKILL')
  await rm(temp, { recursive: true, force: true })
}
