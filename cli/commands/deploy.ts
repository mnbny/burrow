import { defineCommand } from 'citty'
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'

import manifest from '../../package.json' with { type: 'json' }
import { fail, resolveServer, serverArgs } from '../utils/server.ts'

// The server looks for the database under this name in the archive.
const DATABASE_ENTRY = '.burrow-upload.sqlite'

// Viewers could download a database that is also one of the deployed files.
async function isDeployedFile(database: string, target: string) {
  const path = relative(await realpath(target), await realpath(database))
  return !isAbsolute(path) && path.split(sep)[0] !== '..'
}

async function copyDatabase(from: string, to: string) {
  const before = await stat(from)
  await copyFile(from, to)
  const after = await stat(from)
  // SQLite keeps this file while a change is unfinished.
  const journal = await stat(`${from}-journal`).catch(() => null)
  if (journal?.size || after.mtimeMs !== before.mtimeMs) {
    throw new Error(`Another program is changing ${from}. Close it, then deploy again.`)
  }
}

// Builds a tar entry for the database. The database is outside the deployed directory, and not every tar can take files
// from two directories. The entry goes first, because an archive ends where tar's own output ends.
async function* databaseEntry(file: string) {
  const { size } = await stat(file)
  const header = Buffer.alloc(512)
  function writeOctal(value: number, offset: number, digits: number) {
    header.write(value.toString(8).padStart(digits, '0'), offset)
  }
  header.write(DATABASE_ENTRY, 0)
  writeOctal(0o644, 100, 7) // mode
  writeOctal(0, 108, 7) // user
  writeOctal(0, 116, 7) // group
  writeOctal(size, 124, 11)
  writeOctal(Math.floor(Date.now() / 1000), 136, 11) // modification time
  header.write('0', 156) // a regular file
  header.write('ustar\x0000', 257)
  // The checksum counts its own field as spaces.
  header.fill(' ', 148, 156)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  writeOctal(checksum, 148, 6)
  header.writeUInt8(0, 154)

  yield header
  yield* createReadStream(file)
  yield Buffer.alloc((512 - (size % 512)) % 512)
}

type Source = {
  cwd: string
  entry: string
  database: string | undefined
}

async function* archiveEntries(source: Source) {
  const { cwd, entry, database } = source
  if (database) yield* databaseEntry(database)
  // Start tar only when its output is needed. Node discards the output of a process that ends before anything reads it.
  const tar = spawn('tar', ['-cf', '-', '-C', cwd, '--', entry], { stdio: ['ignore', 'pipe', 'inherit'] })
  const finished = new Promise<void>((resolve, reject) => {
    tar.once('error', error => reject(new Error(`Could not run tar: ${error.message}`)))
    tar.once('close', code => {
      if (code === 0) resolve()
      else reject(new Error('tar failed to archive the target.'))
    })
  })
  // The await below reports a failure, but it only runs after the output ends.
  finished.catch(() => {})
  yield* tar.stdout
  await finished
}

async function uploadArchive(url: string, source: Source, headers: Record<string, string>) {
  const temp = await mkdtemp(join(tmpdir(), 'burrow-deploy-'))
  try {
    let { database } = source
    if (database) {
      const copy = join(temp, 'database.sqlite')
      await copyDatabase(database, copy)
      database = copy
    }
    // tar can emit a readable archive and still fail. Finish it before any
    // request can replace live files, using disk rather than buffering in RAM.
    const archive = join(temp, 'deploy.tar.gz')
    await pipeline(archiveEntries({ ...source, database }), createGzip(), createWriteStream(archive))

    const stream = createReadStream(archive)
    try {
      return await fetch(url, {
        body: Readable.toWeb(stream) as ReadableStream,
        duplex: 'half',
        headers,
        method: 'PUT',
      }).catch((error: Error) => {
        throw new Error(`Could not upload to ${url}: ${error.message}`)
      })
    } finally {
      stream.destroy()
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export default defineCommand({
  meta: {
    description: 'Deploy a directory or a single file to burrow',
    name: 'deploy',
  },
  args: {
    dir: { description: 'The directory or file to deploy', required: true, type: 'positional' },
    project: { description: 'First URL path segment, slugified by the server', required: true, type: 'string' },
    slug: {
      description: 'Second URL path segment, slugified by the server (default: server picks a UUID)',
      type: 'string',
    },
    replace: {
      description: 'Replace all files at --slug; keep existing auth and expiry unless supplied',
      type: 'boolean',
    },
    'reset-data': {
      description: 'Discard saved data on --replace and reinitialize from the uploaded HTML',
      type: 'boolean',
    },
    db: { description: 'SQLite database that the pages can use through burrow.sql', type: 'string' },
    password: { description: 'Password required to view this deploy', type: 'string' },
    auth: { description: 'Legacy user:pass credentials; use --password instead', type: 'string' },
    expires: {
      description: 'Days from this deploy until deletion; 0 keeps it forever (new deploy default: 30)',
      type: 'string',
    },
    ...serverArgs,
  },
  async run(context) {
    const { args } = context
    const { host, token } = resolveServer(args)
    if (args.replace && !args.slug) fail('--replace requires --slug.')
    if (args['reset-data'] && !args.replace) fail('--reset-data requires --replace.')
    if (args.password !== undefined && args.auth !== undefined) fail('Use either --password or --auth, not both.')
    if (args.password !== undefined && (!args.password || /[\r\n]|[ \t]$/.test(args.password)))
      fail('--password must be non-empty, without line breaks or trailing spaces or tabs.')
    if (args.auth !== undefined && (!/^[^:]+:.+$/.test(args.auth) || /[\r\n]|[ \t]$/.test(args.auth)))
      fail('--auth must be a complete user:pass pair, without line breaks or trailing spaces or tabs.')
    // The empty username makes older servers reject this instead of silently deploying a public page.
    const auth = args.password === undefined ? args.auth : `:${args.password}`

    const target = await stat(args.dir).catch(() => null)
    if (!target?.isDirectory() && !target?.isFile()) fail(`Not a directory or file: ${args.dir}`)
    if (args.db !== undefined) {
      const database = await stat(args.db).catch(() => null)
      if (!database?.isFile()) fail(`Not a file: ${args.db}`)
      if (await isDeployedFile(args.db, args.dir))
        fail(`Move ${args.db} out of ${args.dir}, or viewers can download it.`)
      const reserved = target.isFile() ? args.dir : join(args.dir, DATABASE_ENTRY)
      if (basename(reserved) === DATABASE_ENTRY && (await stat(reserved).catch(() => null)))
        fail(`Rename ${reserved}. The upload uses that name for the database.`)
    }

    const expires = args.expires === undefined ? undefined : Number(args.expires)
    if (expires !== undefined && (!Number.isFinite(expires) || expires < 0))
      fail('--expires must be a non-negative number of days.')

    // The server normalizes, defaults, and picks the final path; send the raw values.
    const project = encodeURIComponent(args.project)
    const slug = args.slug ? `/${encodeURIComponent(args.slug)}` : ''

    const [cwd, entry] = target.isDirectory() ? [args.dir, '.'] : [dirname(args.dir), basename(args.dir)]
    const source = { cwd, entry, database: args.db }
    const response = await uploadArchive(`${host}/${args.db ? '_deploy-db' : '_deploy'}/${project}${slug}`, source, {
      authorization: `Bearer ${token}`,
      'x-burrow-version': manifest.version,
      ...(args.replace ? { 'x-replace': '1' } : {}),
      ...(args['reset-data'] ? { 'x-reset-data': '1' } : {}),
      ...(expires !== undefined ? { 'x-expires': String(expires) } : {}),
      ...(auth ? { 'x-auth': auth } : {}),
    }).catch((error: Error) => fail(error.message))

    const body = (await response.text()).trim()
    if (args.db && response.status === 405) fail('This server does not support databases. Update it first.')
    if (!response.ok) fail(`Deploy failed (${response.status}): ${body}`)

    const name = basename(args.dir)
    const suffix = target.isFile() && name !== 'index.html' ? encodeURIComponent(name) : ''
    // The URL is the only stdout, so a script can capture it directly.
    console.log(`${host}${body}${suffix}`)
  },
})
