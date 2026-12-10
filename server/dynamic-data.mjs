import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'parse5'

import clientScript from './dynamic-data.client.mjs'
import {
  contractsEqual,
  createCollectionRecord,
  DataError,
  deleteCollectionRecord,
  getCollectionRecord,
  getSingleton,
  getSnapshot,
  listCollection,
  normalizeConfig,
  updateCollectionRecord,
  updateSingleton,
  validateStoredStore,
} from './dynamic-data-core.mjs'

const DATA_FILE = '.data.json'
const BACKUPS_DIR = `${DATA_FILE}.backups`
const MAX_DATA_BODY = 256 * 1024
const MAX_STORE_BYTES = 5 * 1024 * 1024

const SDK_ETAG = `"${createHash('sha256').update(clientScript).digest('base64url')}"`

function extractBurrowConfig(html, filename = 'HTML') {
  const doc = parse(html, { scriptingEnabled: true, sourceCodeLocationInfo: true })
  let found = null
  const stack = [...doc.childNodes]

  // Walk childNodes iteratively so inert <template> content (stored on node.content)
  // is skipped and scriptingEnabled: true matches browser getElementById for <noscript>.
  while (stack.length > 0) {
    const node = stack.pop()
    if (node.tagName === 'script') {
      const attrs = Object.create(null)
      for (const attr of node.attrs) {
        if (!(attr.name in attrs)) attrs[attr.name] = attr.value
      }
      if (attrs.id === 'burrow-config') {
        if (found !== null) throw new DataError(400, `Multiple <script id="burrow-config"> tags in ${filename}.`)
        if (!node.sourceCodeLocation?.endTag) {
          throw new DataError(400, `Unclosed <script id="burrow-config"> in ${filename}.`)
        }
        if ('src' in attrs) {
          throw new DataError(400, `burrow-config in ${filename} must be inline (no src attribute).`)
        }
        const mediaType = (attrs.type || '').split(';')[0].trim().toLowerCase()
        if (mediaType !== 'application/json') {
          throw new DataError(400, `burrow-config in ${filename} must have type="application/json".`)
        }
        found = (node.childNodes || []).map(child => child.value || '').join('')
      }
    }
    if (node.childNodes?.length) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
    }
  }

  if (found === null) return null
  let parsed
  try {
    parsed = JSON.parse(found)
  } catch {
    throw new DataError(400, `Invalid JSON in burrow-config (${filename}).`)
  }
  return normalizeConfig(parsed, randomUUID)
}

function serializeStore(store) {
  const serialized = JSON.stringify(store)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
    throw new DataError(413, 'Data store exceeds 5 MiB limit.', 'STORE_TOO_LARGE')
  }
  return serialized
}

function readLiveStore(slugDir) {
  const file = path.join(slugDir, DATA_FILE)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new DataError(500, 'Data store is corrupt.', 'STORE_CORRUPT')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DataError(500, 'Data store is corrupt.', 'STORE_CORRUPT')
  }
  return { raw, store: validateStoredStore(parsed) }
}

function writeStoreAtomic(slugDir, serialized) {
  const tmp = path.join(slugDir, `${DATA_FILE}.tmp.${randomUUID()}`)
  try {
    fs.writeFileSync(tmp, serialized, { flush: true })
    fs.renameSync(tmp, path.join(slugDir, DATA_FILE))
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Prepares the per-deploy store in staging. Must run synchronously right before the
 * atomic directory swap so preserved live data reflects the latest committed writes.
 */
export function prepareDeployStore(staging, destination, options) {
  const { hasDestination, resetData } = options
  for (const name of fs.readdirSync(staging)) {
    if (name === DATA_FILE || name.startsWith(`${DATA_FILE}.`)) {
      fs.rmSync(path.join(staging, name), { recursive: true, force: true })
    }
  }

  const htmlFiles = fs
    .readdirSync(staging, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') && /\.html$/i.test(entry.name))
    .map(entry => entry.name)
    .sort()

  const found = []
  for (const name of htmlFiles) {
    const store = extractBurrowConfig(fs.readFileSync(path.join(staging, name), 'utf8'), name)
    if (store) found.push({ file: name, store })
  }
  if (found.length > 1) {
    throw new DataError(
      400,
      `Multiple root HTML files define burrow-config: ${found.map(item => item.file).join(', ')}. Keep burrow-config in one root HTML file.`,
    )
  }

  const nextStore = found[0]?.store ?? null
  const nextSerialized = nextStore ? serializeStore(nextStore) : null
  const dataTarget = path.join(staging, DATA_FILE)

  if (!hasDestination || resetData) {
    if (nextSerialized) fs.writeFileSync(dataTarget, nextSerialized, { flush: true })
    return
  }

  let live
  try {
    live = readLiveStore(destination)
  } catch {
    throw new DataError(500, 'Existing data store is corrupt. Pass --replace --reset-data to reset it.')
  }

  if (!live) {
    if (nextSerialized) fs.writeFileSync(dataTarget, nextSerialized, { flush: true })
    return
  }

  if (!nextStore) {
    throw new DataError(
      409,
      'This deploy has saved data and the replacement removes burrow-config. Pass --replace --reset-data to discard existing data.',
    )
  }

  if (!contractsEqual(live.store, nextStore)) {
    throw new DataError(
      409,
      `Data contract changed (collections: [${live.store.collections.join(', ')}] -> [${nextStore.collections.join(', ')}]; singletons: [${live.store.singletons.join(', ')}] -> [${nextStore.singletons.join(', ')}]). Pass --replace --reset-data to discard existing data and reinitialize.`,
    )
  }

  fs.writeFileSync(dataTarget, live.raw, { flush: true })
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function preserveDataBackups(previousDir, destination, options) {
  const { now, resetData } = options
  const previousBackups = path.join(previousDir, BACKUPS_DIR)
  const destinationBackups = path.join(destination, BACKUPS_DIR)
  if (lstatOrNull(previousBackups)?.isDirectory()) {
    fs.renameSync(previousBackups, destinationBackups)
  }

  const previousData = path.join(previousDir, DATA_FILE)
  // Keep raw bytes without parsing so a corrupt store is preserved before reset.
  if (lstatOrNull(previousData)?.isFile()) {
    fs.mkdirSync(destinationBackups, { recursive: true })
    const stamp = new Date(now).toISOString().replaceAll(':', '-')
    const kind = resetData ? 'reset' : 'replace'
    const shortId = randomUUID().slice(0, 8)
    fs.renameSync(previousData, path.join(destinationBackups, `${stamp}-${kind}-${shortId}.json`))
  }
}

export function serveSdk(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' })
    return res.end('method not allowed\n')
  }
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    ETag: SDK_ETAG,
  }
  if (req.headers['if-none-match'] === SDK_ETAG) {
    res.writeHead(304, headers)
    return res.end()
  }
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : clientScript)
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  })
  res.end(JSON.stringify(payload) + '\n')
}

function sendError(res, error) {
  if (error instanceof DataError) {
    return sendJson(res, error.status, { error: error.message, code: error.code })
  }
  return sendJson(res, 500, { error: 'Internal server error.', code: 'SERVER_ERROR' })
}

export function isScopedBurrowPath(urlPath) {
  const rawParts = urlPath.split('/').filter(Boolean)
  if (rawParts.length < 3) return false
  if (rawParts[2] === '_burrow') return true
  try {
    return decodeURIComponent(rawParts[2]) === '_burrow'
  } catch {
    return false
  }
}

function matchRoute(rest, method) {
  if (rest.length === 0) {
    if (method !== 'GET') throw new DataError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED')
    return { kind: 'snapshot' }
  }
  if (rest[0] === 'collections' && rest.length === 2) {
    if (method !== 'GET' && method !== 'POST') {
      throw new DataError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED')
    }
    return { kind: 'collection', name: rest[1] }
  }
  if (rest[0] === 'collections' && rest.length === 3) {
    if (method !== 'GET' && method !== 'PATCH' && method !== 'DELETE') {
      throw new DataError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED')
    }
    return { kind: 'record', name: rest[1], id: rest[2] }
  }
  if (rest[0] === 'singletons' && rest.length === 2) {
    if (method !== 'GET' && method !== 'PATCH') {
      throw new DataError(405, 'Method not allowed.', 'METHOD_NOT_ALLOWED')
    }
    return { kind: 'singleton', name: rest[1] }
  }
  throw new DataError(404, 'Not found.', 'NOT_FOUND')
}

export function handleDataRequest(req, res, urlPath, options) {
  const { root, segmentRe, readMeta, isAuthorized } = options
  try {
    let parts
    try {
      parts = urlPath.split('/').filter(Boolean).map(decodeURIComponent)
    } catch {
      throw new DataError(400, 'Malformed path.', 'BAD_PATH')
    }

    if (parts.length < 4 || parts[2] !== '_burrow' || parts[3] !== 'data') {
      throw new DataError(404, 'Not found.', 'NOT_FOUND')
    }

    const [project, slug] = parts
    if (!segmentRe.test(project) || !segmentRe.test(slug)) {
      throw new DataError(404, 'Not found.', 'NOT_FOUND')
    }

    const route = matchRoute(parts.slice(4), req.method)
    const isMutation = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE'
    const hasBody = req.method === 'POST' || req.method === 'PATCH'

    if (isMutation && req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin') {
      throw new DataError(403, 'Cross-origin request rejected.', 'FORBIDDEN_ORIGIN')
    }

    if (hasBody) {
      const mediaType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      if (mediaType !== 'application/json') {
        throw new DataError(415, 'Content-Type must be application/json.', 'UNSUPPORTED_MEDIA_TYPE')
      }
      if (Number(req.headers['content-length']) > MAX_DATA_BODY) {
        throw new DataError(413, 'Request body exceeds 256 KiB limit.', 'BODY_TOO_LARGE')
      }
    }

    const slugDir = path.join(root, project, slug)
    const slugKey = `${project}/${slug}`
    function authorizeLiveDeploy() {
      let meta
      try {
        meta = readMeta(slugDir)
      } catch {
        throw new DataError(404, 'Deploy not found.', 'DEPLOY_NOT_FOUND')
      }
      if (meta.password && !isAuthorized(req, slugKey, meta.password)) {
        throw new DataError(401, 'Authentication required. Reload to sign in, or see /_burrow/readme.', 'AUTH_REQUIRED')
      }
    }

    authorizeLiveDeploy()

    function requireLiveStore() {
      const live = readLiveStore(slugDir)
      if (!live) {
        // Pages can read this public code, so it keeps the feature's former name.
        throw new DataError(404, 'Dynamic data is not enabled for this deploy.', 'PERSISTENCE_NOT_ENABLED')
      }
      return live.store
    }

    if (req.method === 'GET') {
      const store = requireLiveStore()
      if (route.kind === 'snapshot') return sendJson(res, 200, getSnapshot(store))
      if (route.kind === 'collection') return sendJson(res, 200, listCollection(store, route.name))
      if (route.kind === 'record') return sendJson(res, 200, getCollectionRecord(store, route.name, route.id))
      return sendJson(res, 200, getSingleton(store, route.name))
    }

    if (req.method === 'DELETE') {
      const store = requireLiveStore()
      const result = deleteCollectionRecord(store, route.name, route.id)
      writeStoreAtomic(slugDir, serializeStore(store))
      return sendJson(res, 200, result)
    }

    const chunks = []
    let received = 0
    let aborted = false

    req.on('error', () => {
      aborted = true
    })
    req.on('aborted', () => {
      aborted = true
    })
    req.on('data', chunk => {
      if (aborted) return
      received += chunk.length
      if (received > MAX_DATA_BODY) {
        aborted = true
        if (!res.headersSent) {
          sendJson(res, 413, { error: 'Request body exceeds 256 KiB limit.', code: 'BODY_TOO_LARGE' })
        }
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (aborted || res.headersSent || !req.complete) return
      try {
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          throw new DataError(400, 'Invalid JSON request body.', 'INVALID_JSON')
        }

        // Re-check live deploy existence, credentials, and store right before commit
        // so a slow body cannot bypass a credential change, replacement, or expiry sweep.
        authorizeLiveDeploy()
        const store = requireLiveStore()

        let result
        let status = 200
        if (route.kind === 'collection') {
          result = createCollectionRecord(store, route.name, body, randomUUID)
          status = 201
        } else if (route.kind === 'record') {
          result = updateCollectionRecord(store, route.name, route.id, body)
        } else {
          result = updateSingleton(store, route.name, body)
        }

        writeStoreAtomic(slugDir, serializeStore(store))
        sendJson(res, status, result)
      } catch (error) {
        if (!res.headersSent) sendError(res, error)
      }
    })
  } catch (error) {
    if (!res.headersSent) sendError(res, error)
  }
}
