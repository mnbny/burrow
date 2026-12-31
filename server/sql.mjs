import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { DataError } from './dynamic-data-core.mjs'
import workerScript from './sql.worker.mjs'
import { authorizeApiRequest, readBody, requireJsonBody, requireSameOrigin, sendJson } from './utils/api.mjs'
import { DATA_FILE, DATABASE_FILE, discard, isPresent, linkOrCopy, statOrNull } from './utils/storage.mjs'

// The CLI adds the database to its archive under this name, which no site is likely to use.
const UPLOADED_DATABASE = '.burrow-upload.sqlite'

const MAX_SQL_BODY = 1024 * 1024
const MAX_WORKER_KILOBYTES = 512 * 1024
// A query refuses a result larger than 10 MB itself. This also covers what SQLite puts into its error messages.
const MAX_WORKER_OUTPUT = 11 * 1024 * 1024
const MAX_WORKERS = 2
// Each open request can hold a full body and a full result in memory, so this bounds what clients can use.
const MAX_OPEN_REQUESTS = 32
const TIME_LIMIT = 5000
const WAIT_LIMIT = 5000
const CHECK_TIME_LIMIT = 30_000

function residentKilobytes(pid) {
  try {
    return Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'latin1'))?.[1] ?? 0)
  } catch {
    // Not Linux, or the process has ended.
    return 0
  }
}

// Runs one job in a process of its own, so no SQL can block, crash, or exhaust the server. SQLite has no memory limit
// in Node, so this watches the process from outside. Resolves to everything the process printed.
function runWorker(name, args, options) {
  const { input = '', timeLimit } = options
  return new Promise((resolve, reject) => {
    const flags = ['--no-warnings', '--max-old-space-size=128', '--input-type=module', '--eval', workerScript]
    // The empty environment keeps deploy tokens out of the process.
    const worker = spawn(process.execPath, [...flags, ...args], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks = []
    let size = 0
    let failure
    function stop(error) {
      failure ??= error
      worker.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      stop(new DataError(504, `The ${name} ran for longer than ${timeLimit / 1000} seconds.`, 'SQL_TIMEOUT'))
    }, timeLimit)
    const watcher = setInterval(() => {
      if (residentKilobytes(worker.pid) <= MAX_WORKER_KILOBYTES) return
      stop(new DataError(413, `The ${name} used more than 512 MB of memory.`, 'SQL_OUT_OF_MEMORY'))
    }, 10)
    function settle() {
      clearTimeout(timer)
      clearInterval(watcher)
    }

    worker.on('error', error => {
      settle()
      reject(error)
    })
    worker.on('close', (code, signal) => {
      settle()
      // A process can still end normally after it passed a limit.
      if (failure) return reject(failure)
      if (code === 0) return resolve(Buffer.concat(chunks))
      if (!signal) return reject(new Error(`The ${name} process ended with code ${code}.`))
      const message = `The system stopped the ${name}, probably for lack of memory.`
      reject(new DataError(413, message, 'SQL_OUT_OF_MEMORY'))
    })
    worker.stdout.on('data', chunk => {
      size += chunk.length
      if (size > MAX_WORKER_OUTPUT) {
        return stop(new DataError(413, `The ${name} returned more than 10 MB.`, 'RESULT_TOO_LARGE'))
      }
      chunks.push(chunk)
    })
    // The process can end while a pipe is in use. The close event above reports how it ended.
    for (const pipe of [worker.stdin, worker.stdout]) pipe.on('error', () => {})
    worker.stdin.end(input)
  })
}

async function runJob(name, args, options) {
  const output = await runWorker(name, args, options)
  const bodyStart = output.indexOf('\n') + 1
  const { error, isChanged } = JSON.parse(output.toString('utf8', 0, bodyStart))
  if (error) throw new DataError(error.status, error.message, error.code)
  return { isChanged, body: output.subarray(bodyStart) }
}

/** Puts the uploaded database in place in staging. Fails unless it is a sound database that Burrow can serve. */
export async function acceptUploadedDatabase(staging) {
  const file = path.join(staging, UPLOADED_DATABASE)
  if (!statOrNull(file)?.isFile()) throw new DataError(400, 'The upload has no database.')
  await runJob('integrity check', ['check', file], { timeLimit: CHECK_TIME_LIMIT })
  // An archive can carry a mode that would stop later queries from writing to their copies.
  fs.chmodSync(file, 0o644)
  fs.renameSync(file, path.join(staging, DATABASE_FILE))
}

/**
 * Keeps the live database in a replacement, or decides whether an uploaded one may replace it. Must run in the
 * same synchronous turn as the directory swap.
 */
export function prepareDeployDatabase(staging, destination, options) {
  const { previous, hasUpload } = options
  const live = path.join(destination, DATABASE_FILE)
  if (!previous || !isPresent(live)) return
  if (!hasUpload) return linkOrCopy(live, path.join(staging, DATABASE_FILE))
  if (previous.maintenance && previous.pulled) return
  throw new DataError(
    409,
    'This deploy has a live database that can hold newer changes. Run burrow maintenance on, then burrow pull --db. Make your changes to the downloaded file and deploy that.',
  )
}

// One object for each deploy's current database. A request saves its result only if the object is still the one from
// when it arrived. The version is a random id that changes with every save, so pages can notice changes. A restart
// makes new ids, so pages read again once.
const databases = new Map()

function databaseOf(slugKey) {
  if (!databases.has(slugKey)) databases.set(slugKey, { version: randomUUID() })
  return databases.get(slugKey)
}

/** Call this whenever a deploy's database is replaced or removed, so no earlier request saves into the next one. */
export function forgetDatabase(slugKey) {
  databases.delete(slugKey)
}

const running = new Set()
const waiting = []

function startNext() {
  const next = waiting.findIndex(entry => !running.has(entry.slugKey))
  if (next === -1 || running.size >= MAX_WORKERS) return
  const [{ slugKey, start }] = waiting.splice(next, 1)
  running.add(slugKey)
  start()
}

// Runs the queries of one deploy one at a time, in arrival order. Other deploys can use the remaining worker.
async function takeTurn(slugKey, res, run) {
  // The close event below never comes if the client has already left.
  if (res.destroyed) return
  await new Promise((resolve, reject) => {
    const timer = setTimeout(leave, WAIT_LIMIT, busy)
    const entry = {
      slugKey,
      start() {
        clearTimeout(timer)
        resolve()
      },
    }
    function leave(createError) {
      const index = waiting.indexOf(entry)
      if (index === -1) return
      waiting.splice(index, 1)
      clearTimeout(timer)
      reject(createError())
    }
    waiting.push(entry)
    res.once('close', () => leave(() => new Error('client disconnected')))
    startNext()
  })
  try {
    await run()
  } finally {
    running.delete(slugKey)
    startNext()
  }
}

function busy() {
  return new DataError(503, 'Too many queries are running. Try again in a few seconds.', 'SQL_BUSY')
}

async function runQuery(req, res, target, options) {
  const { input, database } = options
  const { root, slugKey } = target
  authorizeApiRequest(req, target)
  const live = requireDatabase(target)
  let { version } = databaseOf(slugKey)

  const job = path.join(root, '.staging', randomUUID())
  const snapshot = path.join(job, 'live.sqlite')
  const work = path.join(job, 'work.sqlite')
  fs.mkdirSync(job, { recursive: true })
  try {
    // The live file only ever changes by being replaced, so this second name keeps the version this query started with.
    linkOrCopy(live, snapshot)
    const { isChanged, body } = await runJob('query', ['query', snapshot, work], { input, timeLimit: TIME_LIMIT })

    // Everything from here to the rename happens in one synchronous turn, so no deploy, expiry, password change, or
    // maintenance can come between the check and the save.
    authorizeApiRequest(req, target)
    if (isChanged) {
      if (databases.get(slugKey) !== database) {
        throw new DataError(
          409,
          'The database was replaced before this was saved, so nothing changed. Reload the page.',
          'DATABASE_CHANGED',
        )
      }
      fs.renameSync(work, live)
      version = randomUUID()
      database.version = version
    }
    // The worker's body is a complete JSON object. Only the server knows the version, so it goes in at the front.
    sendJson(res, 200, Buffer.concat([Buffer.from(`{"version":"${version}",`), body.subarray(1)]))
  } finally {
    discard(job)
  }
}

function requireDatabase(target) {
  const { slugDir, slugKey } = target
  const live = path.join(slugDir, DATABASE_FILE)
  if (!fs.existsSync(live)) {
    const hint = fs.existsSync(path.join(slugDir, DATA_FILE))
      ? `It has JSON data; use /${slugKey}/_burrow/data.`
      : 'Add one with burrow deploy --db.'
    throw new DataError(404, `This deploy has no database. ${hint}`, 'DATABASE_NOT_FOUND')
  }
  return live
}

let openRequests = 0

export function handleSqlRequest(req, res, target) {
  if (target.rest.length) throw new DataError(404, 'Not found.', 'NOT_FOUND')
  if (req.method === 'GET') {
    authorizeApiRequest(req, target)
    requireDatabase(target)
    return sendJson(res, 200, databaseOf(target.slugKey))
  }
  if (req.method !== 'POST') throw new DataError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED')

  requireSameOrigin(req)
  requireJsonBody(req, MAX_SQL_BODY)
  authorizeApiRequest(req, target)
  requireDatabase(target)

  if (openRequests >= MAX_OPEN_REQUESTS) throw busy()
  openRequests += 1
  res.once('close', () => {
    openRequests -= 1
  })
  const database = databaseOf(target.slugKey)
  readBody(req, res, MAX_SQL_BODY, input =>
    takeTurn(target.slugKey, res, () => runQuery(req, res, target, { input, database })),
  )
}
