// Runs one job in its own process, which the server can kill at any moment. See sql.mjs.
//
//   check {file}         Fails unless the file is a sound database that Burrow can serve.
//   query {live} {work}  Copies the live database, then runs the statements from stdin on the copy as one transaction.
//
// Stdout is one line of JSON about the outcome. After a query, the response body follows it.
import fs from 'node:fs'
import { constants, DatabaseSync } from 'node:sqlite'

import { DataError } from './dynamic-data-core.mjs'

const MAX_DATABASE_BYTES = 50 * 1024 * 1024
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

// These only read, apart from user_version, which SQLite leaves to its users. Full-text and R-tree tables run
// data_version and page_size on their own.
const ALLOWED_PRAGMAS = new Set([
  'data_version',
  'foreign_key_check',
  'foreign_key_list',
  'index_info',
  'index_list',
  'index_xinfo',
  'page_size',
  'table_info',
  'table_list',
  'table_xinfo',
  'user_version',
])

function readHeader(file) {
  const header = Buffer.alloc(100)
  const descriptor = fs.openSync(file, 'r')
  try {
    fs.readSync(descriptor, header)
  } finally {
    fs.closeSync(descriptor)
  }
  return header
}

// SQLite increments this number in every transaction that changes the database.
function changeCounter(file) {
  return readHeader(file).readUInt32BE(24)
}

function check(file) {
  const size = fs.statSync(file).size
  if (size > MAX_DATABASE_BYTES) throw new DataError(413, 'The database is larger than 50 MB.')
  const header = readHeader(file)
  if (size < header.length || header.toString('latin1', 0, 16) !== 'SQLite format 3\0') {
    throw new DataError(400, 'The file passed to --db is not a SQLite database.')
  }
  // In WAL mode, recent changes can sit in a second file that was not uploaded.
  if (header[18] !== 1 || header[19] !== 1) {
    throw new DataError(400, 'The database is in WAL mode. Run PRAGMA journal_mode=DELETE on it, then deploy again.')
  }

  let problems
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    problems = db
      .prepare('PRAGMA integrity_check(3)')
      .all()
      .map(row => row.integrity_check)
  } catch (error) {
    problems = [error.message]
  }
  if (problems.join() !== 'ok') {
    throw new DataError(400, `The database failed SQLite's integrity check: ${problems.join('; ')}`)
  }
}

function openCopy(file) {
  const db = new DatabaseSync(file, { defensive: true })
  // Only the server's rename publishes this copy, so SQLite does not have to survive a crash. Without files for
  // journals and temporary data, a killed query leaves only the copy.
  db.exec('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=0')
  db.exec('PRAGMA trusted_schema=OFF')
  const { page_size: pageSize } = db.prepare('PRAGMA page_size').get()
  db.exec(`PRAGMA max_page_count=${Math.floor(MAX_DATABASE_BYTES / pageSize)}`)
  db.limits.attach = 0
  db.limits.length = MAX_DATABASE_BYTES
  return db
}

function parseRequest(raw) {
  let request
  try {
    request = JSON.parse(raw)
  } catch {
    throw new DataError(400, 'Invalid JSON request body.', 'INVALID_JSON')
  }
  const isBatch = Array.isArray(request?.statements)
  const statements = isBatch ? request.statements : [request]
  if (!statements.length || statements.some(statement => typeof statement?.sql !== 'string')) {
    throw new DataError(
      400,
      'Send {"sql": "...", "params": [...]} or {"statements": [{"sql": "...", "params": [...]}]}.',
    )
  }
  return { isBatch, statements }
}

function toSqlValue(value) {
  // Node binds every JavaScript number as REAL, which would store 5 as "5.0" in a TEXT column.
  if (typeof value === 'boolean' || Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value === 'number' && (Number.isInteger(value) || !Number.isFinite(value))) {
    // JSON.parse has already rounded it, so it could match another row.
    throw new DataError(400, 'A number in params is too large for JSON to carry exactly. Send it as text.', 'SQL_ERROR')
  }
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  throw new DataError(400, 'params can hold only strings, numbers, booleans, and null.', 'SQL_ERROR')
}

function tooManyParams() {
  return new DataError(400, 'The statement has fewer placeholders than params.', 'SQL_ERROR')
}

function isBlank(sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\s;]+/g, '') === ''
}

function prepare(db, sql, params) {
  if (isBlank(sql)) throw new DataError(400, 'The sql string holds no statement.', 'SQL_ERROR')
  const statement = db.prepare(sql)
  // Node takes id, :id, @id, and $id for the same placeholder, and 1 and ?1.
  const count = new Set(Object.keys(params).map(name => name.replace(/^[:@$?]/, ''))).size
  const limit = db.limits.variableNumber
  // SQLite would otherwise run the first statement and silently ignore the rest.
  if (!isBlank(sql.slice(statement.sourceSQL.length))) {
    throw new DataError(
      400,
      'Send one statement in each sql string. To run several, send {"statements": [...]}.',
      'SQL_ERROR',
    )
  }

  // SQLite would otherwise read a placeholder without a value as NULL. Allowing only as many placeholders as there
  // are values makes it reject the statement. The first prepare already loaded any virtual table, whose own
  // statements need the normal limit.
  if (count > limit) throw tooManyParams()
  db.limits.variableNumber = count
  try {
    db.prepare(sql)
  } catch {
    throw new DataError(400, 'The statement has more placeholders than params.', 'SQL_ERROR')
  } finally {
    db.limits.variableNumber = limit
  }
  return statement
}

function assertUniqueColumns(statement) {
  const names = statement.columns().map(column => column.name)
  const duplicate = names.find((name, index) => names.indexOf(name) !== index)
  if (duplicate !== undefined) {
    throw new DataError(400, `Two result columns are named ${duplicate}. Rename one with AS.`, 'SQL_ERROR')
  }
}

function assertJsonRow(row) {
  for (const [name, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) {
      const hint = `Select hex(${name}) instead, and write it back with unhex(?).`
      throw new DataError(400, `Column ${name} holds a BLOB, which JSON cannot carry. ${hint}`, 'SQL_ERROR')
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new DataError(400, `Column ${name} holds an infinite number, which JSON cannot carry.`, 'SQL_ERROR')
    }
  }
}

function describe(error, refusal) {
  if (error instanceof DataError) return error
  if (error.code === 'ERR_OUT_OF_RANGE') {
    const hint = 'Select it with CAST(column AS TEXT) instead.'
    return new DataError(400, `An integer is too large for JSON to carry exactly. ${hint}`, 'SQL_ERROR')
  }
  // The low byte of an extended SQLite error code is its general kind.
  switch (error.errcode & 0xff) {
    case 11: // SQLITE_CORRUPT
    case 26: // SQLITE_NOTADB
      return new DataError(500, `The database is corrupt: ${error.message}`, 'DATABASE_CORRUPT')
    case 13: // SQLITE_FULL
      return new DataError(
        413,
        "The database would grow past 50 MB, or the server's disk is full.",
        'DATABASE_TOO_LARGE',
      )
    case 19: // SQLITE_CONSTRAINT
      return new DataError(409, error.message, 'SQL_CONSTRAINT')
    case 23: // SQLITE_AUTH
      return new DataError(400, refusal ?? error.message, 'SQL_ERROR')
    case 25: // SQLITE_RANGE
      return tooManyParams()
    default:
      return new DataError(400, error.message, 'SQL_ERROR')
  }
}

function query(live, work) {
  const { isBatch, statements } = parseRequest(fs.readFileSync(0, 'utf8'))

  fs.copyFileSync(live, work)

  const parts = []
  let size = 0
  function write(part) {
    size += Buffer.byteLength(part)
    if (size > MAX_RESPONSE_BYTES) {
      throw new DataError(413, 'The result is larger than 10 MB. Select fewer rows or columns.', 'RESULT_TOO_LARGE')
    }
    parts.push(part)
  }

  let refusal
  function authorize(action, name) {
    if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
      refusal = 'ATTACH and DETACH are not allowed.'
    } else if (action === constants.SQLITE_TRANSACTION) {
      refusal = 'BEGIN, COMMIT, and ROLLBACK are not allowed. Each request is already one transaction.'
    } else if (action === constants.SQLITE_PRAGMA && !ALLOWED_PRAGMAS.has(name.toLowerCase())) {
      refusal = `PRAGMA ${name} is not allowed.`
    } else {
      return constants.SQLITE_OK
    }
    return constants.SQLITE_DENY
  }

  let db
  let countChanges
  function run(statement) {
    const { sql } = statement
    const params = statement.params ?? []
    if (typeof params !== 'object') {
      throw new DataError(400, 'params must be an array, or an object for named placeholders.', 'SQL_ERROR')
    }
    const values = Array.isArray(params)
      ? params.map(toSqlValue)
      : [Object.fromEntries(Object.entries(params).map(([name, value]) => [name, toSqlValue(value)]))]

    const prepared = prepare(db, sql, params)
    assertUniqueColumns(prepared)
    const { total } = countChanges.get()
    write('{"rows":[')
    let separator = ''
    for (const row of prepared.iterate(...values)) {
      assertJsonRow(row)
      write(separator + JSON.stringify(row))
      separator = ','
    }
    const after = countChanges.get()
    // changes() still holds the count of an earlier statement when this one changed no rows.
    write(`],"changes":${after.total === total ? 0 : after.direct}}`)
  }

  if (isBatch) write('{"results":[')
  let current = 0
  try {
    db = openCopy(work)
    countChanges = db.prepare('SELECT changes() AS direct, total_changes() AS total')
    db.exec('BEGIN')
    db.setAuthorizer(authorize)
    for (const statement of statements) {
      if (current) write(',')
      current += 1
      run(statement)
    }
    db.setAuthorizer(null)
    db.exec('COMMIT')
  } catch (error) {
    const { status, message, code } = describe(error, refusal)
    throw new DataError(status, isBatch && current ? `Statement ${current}: ${message}` : message, code)
  }
  if (isBatch) write(']}')
  db.close()

  const isChanged = changeCounter(work) !== changeCounter(live)
  if (isChanged) {
    const descriptor = fs.openSync(work, 'r+')
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
  }
  return { isChanged, body: parts.join('') }
}

try {
  // If the host runs out of memory, Linux should stop this process and not the server.
  fs.writeFileSync('/proc/self/oom_score_adj', '1000')
} catch {
  // Not Linux.
}

const [job, ...files] = process.argv.slice(1)
let outcome = {}
let body = ''
try {
  if (job === 'check') check(...files)
  else ({ body, ...outcome } = query(...files))
} catch (error) {
  if (!(error instanceof DataError)) throw error
  outcome = { error: { status: error.status, message: error.message, code: error.code } }
}
process.stdout.write(JSON.stringify(outcome) + '\n' + body)
