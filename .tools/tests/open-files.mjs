// Runs inside the app container, with the data directory on FUSE storage. See e2e.sh.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

const [bundle, version, dataDir] = process.argv.slice(2)
const host = 'http://127.0.0.1:8080'
const token = 'test-token'
const large = Buffer.alloc(64 * 1024 * 1024)
// Runs the hourly sweep every second.
const HOOK = `const real = setTimeout
globalThis.setTimeout = (run, ms, ...rest) => real(run, ms === 3_600_000 ? 1000 : ms, ...rest)`

function archive(files) {
  const site = fs.mkdtempSync('/tmp/site-')
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(site, name)), { recursive: true })
    fs.writeFileSync(path.join(site, name), content)
  }
  return execFileSync('tar', ['-cz', '-C', site, '.'], { maxBuffer: 2 * large.length })
}

function deployHeaders(extra) {
  return { authorization: `Bearer ${token}`, 'x-burrow-version': version, ...extra }
}

async function deploy(slug, files, headers) {
  const area = '.burrow-upload.sqlite' in files ? '_deploy-db' : '_deploy'
  const response = await fetch(`${host}/${area}/open/${slug}`, {
    method: 'PUT',
    headers: deployHeaders(headers),
    body: archive(files),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, 200)
}

// Resolves once the download has started, and leaves the server holding the file open.
async function startDownload(url, authorization) {
  const headers = { authorization }
  const response = await new Promise((resolve, reject) => http.get(url, { headers }, resolve).on('error', reject))
  assert.equal(response.statusCode, 200)
  return async () => {
    let received = 0
    for await (const chunk of response) received += chunk.length
    return received
  }
}

const passwordHeader = password => `Basic ${Buffer.from(`:${password}`).toString('base64')}`

async function sql(slug, statement) {
  const response = await fetch(`${host}/open/${slug}/_burrow/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sql: statement }),
    signal: AbortSignal.timeout(15_000),
  })
  const answer = await response.json()
  assert.equal(response.status, 200, answer.error)
  return answer
}

async function assertServerAnswers(moment) {
  const response = await fetch(host, { signal: AbortSignal.timeout(5000) }).catch(() => null)
  assert.equal(response?.status, 404, `The server stopped answering after ${moment}`)
}

const server = spawn(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(HOOK)}`, bundle], {
  env: { ...process.env, DATA_DIR: dataDir, DEPLOY_TOKENS: token },
  stdio: 'inherit',
})
try {
  for (let attempt = 0; attempt < 50 && !(await fetch(host).catch(() => null)); attempt++) await delay(100)

  await deploy('replaced', { 'index.html': 'first', 'assets/large.bin': large })
  const finishReplaced = await startDownload(`${host}/open/replaced/assets/large.bin`, passwordHeader(''))
  await deploy('replaced', { 'index.html': 'second' }, { 'x-replace': '1' })
  await assertServerAnswers('a replacement during a download')
  assert.equal(await (await fetch(`${host}/open/replaced/`)).text(), 'second')
  assert.equal(await finishReplaced(), large.length)

  await deploy('left', { 'index.html': 'x', 'assets/large.bin': large })
  const countOpenFiles = () => fs.readdirSync(`/proc/${server.pid}/fd`).length
  const openBefore = countOpenFiles()
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await new Promise((resolve, reject) =>
      http.get(`${host}/open/left/assets/large.bin`, resolve).on('error', reject),
    )
    response.once('data', () => response.destroy())
    await once(response, 'close')
  }
  await delay(500)
  assert(countOpenFiles() < openBefore + 5, 'Cancelled downloads left their files open')

  const body = archive({ 'assets/noise.bin': randomBytes(16 * 1024 * 1024) })
  const upload = http.request(`${host}/_deploy/open/cancelled`, {
    method: 'PUT',
    headers: deployHeaders({ 'content-length': body.length }),
  })
  upload.on('error', () => {})
  upload.write(body.subarray(0, body.length / 2))
  const isExtracting = () => fs.globSync(`${dataDir}/.staging/*/assets/noise.bin`).length > 0
  for (let attempt = 0; attempt < 100 && !isExtracting(); attempt++) await delay(50)
  assert(isExtracting(), 'The upload never started to extract')
  upload.destroy()
  await delay(500)
  await assertServerAnswers('a cancelled upload')

  const files = { 'a.txt': 'private', 'assets/large.bin': large, 'index.html': 'private', 'z.txt': 'private' }
  await deploy('expired', files, { 'x-auth': ':secret', 'x-expires': '0.00002' })
  const finishExpired = await startDownload(`${host}/open/expired/assets/large.bin`, passwordHeader('secret'))
  await delay(4000)
  await assertServerAnswers('an expiration during a download')
  for (const name of ['', 'a.txt', 'z.txt']) {
    assert.equal((await fetch(`${host}/open/expired/${name}`)).status, 404, `Expired file is still served: ${name}`)
  }
  assert.equal(await finishExpired(), large.length)

  const database = '/tmp/open.sqlite'
  const db = new DatabaseSync(database)
  db.exec(`CREATE TABLE filler (b); INSERT INTO filler VALUES (zeroblob(${32 * 1024 * 1024}))`)
  db.exec('CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1)')
  db.close()
  const size = fs.statSync(database).size
  await deploy('database', { 'index.html': 'first', '.burrow-upload.sqlite': fs.readFileSync(database) })
  const finishPull = await startDownload(`${host}/_deploy/open/database/db`, `Bearer ${token}`)
  assert.equal((await sql('database', 'UPDATE t SET n = 2')).changes, 1)
  await assertServerAnswers('a SQL edit during a pull')
  await deploy('database', { 'index.html': 'second' }, { 'x-replace': '1' })
  await assertServerAnswers('a replacement during a pull')
  assert.equal((await sql('database', 'UPDATE t SET n = n + 1 RETURNING n')).rows[0].n, 3)
  assert.equal(await finishPull(), size)
  assert.equal((await sql('database', 'SELECT n FROM t')).rows[0].n, 3)

  // Files that something still held open stay behind for the hourly sweep. Queries never leave any.
  await delay(1000)
  const leftovers = fs.globSync(`${dataDir}/.staging/*/{live,work}.sqlite`)
  assert.deepEqual(leftovers, [], 'A query left its working files behind')
  console.log(
    'ok: replacing, cancelling, and expiring deploys with open files is safe on FUSE storage, and closes them',
  )
} finally {
  server.kill('SIGKILL')
}
