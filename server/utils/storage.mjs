import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const META_FILE = '.meta.json'
export const DATA_FILE = '.data.json'
export const DATABASE_FILE = '.data.sqlite'
const SERVER_FILES = [META_FILE, DATA_FILE, DATABASE_FILE]
const SAVED_FILES = [DATA_FILE, DATABASE_FILE]

export function statOrNull(target) {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

/** Fails when storage cannot answer, so an entry that is only unreadable never counts as absent. */
export function isPresent(target) {
  return fs.statSync(target, { throwIfNoEntry: false }) !== undefined
}

/**
 * Deletes a directory in the background. Never delete a deploy or a staging directory with rmSync. FUSE storage, such
 * as an Unraid user share, keeps a deleted file in its directory while something still reads it. rmSync then throws, or
 * loops forever on Node 24. This fails quietly instead, and the staging sweep retries.
 */
export function discard(dir) {
  fs.rm(dir, { recursive: true, force: true }, () => {})
}

export function writeFileAtomic(file, content) {
  const temp = `${file}.tmp.${randomUUID()}`
  try {
    fs.writeFileSync(temp, content, { flush: true })
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}

/** Gives a file that never changes in place a second name. Copies it where storage has no hard links. */
export function linkOrCopy(from, to) {
  try {
    fs.linkSync(from, to)
  } catch {
    fs.copyFileSync(from, to)
  }
}

export function readMeta(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf8'))
  // Existing deploys store user:pass; their password still opens the page.
  return { ...meta, password: meta.auth?.slice(meta.auth.indexOf(':') + 1) }
}

/** Merges the changes into the metadata of a live deploy. An undefined value removes its field. */
export function updateMeta(dir, changes) {
  const file = path.join(dir, META_FILE)
  writeFileAtomic(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes }))
}

export function removeUploadedServerFiles(staging) {
  for (const name of fs.readdirSync(staging)) {
    // The prefix also covers backups and temporary files, and an upload can use any of these names for a directory.
    if (SERVER_FILES.some(file => name.startsWith(file))) {
      fs.rmSync(path.join(staging, name), { recursive: true, force: true })
    }
  }
}

/** Moves the saved data of a replaced deploy, and its earlier backups, into the deploy that replaced it. */
export function preserveBackups(previousDir, destination, options) {
  const { replacedAt, resetData } = options
  for (const file of SAVED_FILES) {
    // The previous deploy is deleted after this, so nothing in it may be missed.
    const previousBackups = path.join(previousDir, `${file}.backups`)
    const backups = path.join(destination, `${file}.backups`)
    if (isPresent(previousBackups)) fs.renameSync(previousBackups, backups)

    // Moved without parsing, so even a corrupt store survives a reset.
    const previousFile = path.join(previousDir, file)
    if (!isPresent(previousFile)) continue
    fs.mkdirSync(backups, { recursive: true })
    const kind = resetData && file === DATA_FILE ? 'reset' : 'replace'
    const name = `${replacedAt.replaceAll(':', '-')}-${kind}-${randomUUID().slice(0, 8)}${path.extname(file)}`
    fs.renameSync(previousFile, path.join(backups, name))
  }
}

/** Finds a backup by name. The caller must validate the name. */
export function backupPath(slugDir, name) {
  const file = SAVED_FILES.find(saved => path.extname(saved) === path.extname(name)) ?? DATA_FILE
  return path.join(slugDir, `${file}.backups`, name)
}

export function listBackups(slugDir) {
  const names = SAVED_FILES.flatMap(file => {
    const dir = path.join(slugDir, `${file}.backups`)
    return fs.existsSync(dir) ? fs.readdirSync(dir) : []
  })
  // Names start with a timestamp, so this puts the newest first.
  names.sort().reverse()
  return names.map(name => ({ name, size: fs.statSync(backupPath(slugDir, name)).size }))
}
