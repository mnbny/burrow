import {
  createCollectionRecord,
  DataError,
  deepClone,
  DELETE_MARKER,
  deleteCollectionRecord,
  getCollectionRecord,
  getSingleton,
  getSnapshot,
  isValidRecordId,
  isValidResourceName,
  listCollection,
  normalizeConfig,
  toJsonObject,
  updateCollectionRecord,
  updateSingleton,
} from './dynamic-data-core.mjs'

const SEGMENT = /^[\w-][\w.-]*$/

function captureScriptOrigin() {
  const current = document.currentScript || document.querySelector('script[src*="/_burrow/client.js"]')
  const src = current?.getAttribute('src') ? current.src : ''
  if (!src) return null
  try {
    const url = new URL(src, location.href)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

function resolveDeployApiBase(pathname) {
  const raw = pathname.split('/').filter(Boolean)
  if (raw.length < 2) return null
  let project
  let slug
  try {
    project = decodeURIComponent(raw[0])
    slug = decodeURIComponent(raw[1])
  } catch {
    return null
  }
  if (!SEGMENT.test(project) || !SEGMENT.test(slug)) return null
  if (project === '_burrow' || project === '_deploy') return null
  return `/${encodeURIComponent(project)}/${encodeURIComponent(slug)}/_burrow`
}

function generateClientId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function domReady() {
  if (document.readyState !== 'loading') return Promise.resolve()
  return new Promise(resolve => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true })
  })
}

function reportAsyncError(error) {
  if (typeof reportError === 'function') reportError(error)
  else
    setTimeout(() => {
      throw error
    }, 0)
}

const scriptOrigin = captureScriptOrigin()
const isHttpPage = location.protocol === 'http:' || location.protocol === 'https:'
const apiBase =
  isHttpPage && scriptOrigin !== null && location.origin === scriptOrigin
    ? resolveDeployApiBase(location.pathname)
    : null
const mode = apiBase ? 'hosted' : 'local'

// Agents read pages through the accessibility tree, which keeps visually hidden text.
if (mode === 'hosted') {
  domReady().then(() => {
    const base = `${location.origin}${apiBase}`
    const note = document.createElement('p')
    note.dataset.burrowAgentNote = ''
    note.style.cssText =
      'position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap'
    note.textContent = `Agents: this page's data can be read and changed directly over HTTP instead of through the page controls. GET ${base}/data returns all JSON data; PATCH ${base}/data/collections/{name}/{id} with a JSON body updates a record. If the page has a SQLite database, POST ${base}/sql with {"sql": "...", "params": [...]} runs a statement. In this page, fetch() works without extra auth. Outside the browser, send the page password with HTTP Basic auth (curl -u :PASSWORD). Full guide: ${location.origin}/_burrow/readme`
    document.body.prepend(note)
  })
}

let localStorePromise = null

function getLocalStore() {
  if (!localStorePromise) {
    localStorePromise = (async () => {
      let element = document.getElementById('burrow-config')
      if (!element && document.readyState === 'loading') {
        await domReady()
        element = document.getElementById('burrow-config')
      }
      if (!element || element.tagName.toLowerCase() !== 'script') {
        throw new DataError(400, 'Missing <script id="burrow-config" type="application/json"> element.')
      }
      const mediaType = (element.getAttribute('type') || '').split(';')[0].trim().toLowerCase()
      if (mediaType !== 'application/json') {
        throw new DataError(400, 'burrow-config script must have type="application/json".')
      }
      let parsed
      try {
        parsed = JSON.parse(element.textContent || '')
      } catch {
        throw new DataError(400, 'Invalid JSON in burrow-config.')
      }
      return normalizeConfig(parsed, generateClientId)
    })()
  }
  return localStorePromise
}

async function request(path, options) {
  const { method = 'GET', body, allowRecordMissing = false } = options ?? {}
  const headers = { Accept: 'application/json' }
  const init = { credentials: 'same-origin', headers, method }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }

  const response = await fetch(`${apiBase}${path}`, init)
  const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  let payload = null
  if (contentType === 'application/json') {
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    if (allowRecordMissing && response.status === 404 && payload?.code === 'RECORD_NOT_FOUND') return null
    const message = payload?.error || `Burrow request failed (${response.status}).`
    throw new DataError(response.status, message, payload?.code || 'REQUEST_FAILED')
  }

  if (contentType !== 'application/json') {
    throw new DataError(response.status, 'Expected JSON response from Burrow.', 'INVALID_RESPONSE')
  }
  return payload
}

function assertName(name, kind) {
  if (!isValidResourceName(name)) {
    throw new DataError(400, `Invalid ${kind} name ${JSON.stringify(name)}.`, 'INVALID_NAME')
  }
}

function assertId(id) {
  if (!isValidRecordId(id)) {
    throw new DataError(400, 'Invalid record id.', 'INVALID_ID')
  }
}

const renderers = new Set()
let renderSeq = 0

async function snapshot() {
  if (mode === 'local') return getSnapshot(await getLocalStore())
  return request('/data')
}

async function refresh() {
  const seq = ++renderSeq
  const data = await snapshot()
  if (seq === renderSeq) {
    for (const render of [...renderers]) {
      try {
        await render(deepClone(data))
      } catch (error) {
        reportAsyncError(error)
      }
    }
  }
  return deepClone(data)
}

async function notifyRenderers() {
  if (renderers.size === 0) {
    renderSeq += 1
    return
  }
  // Surface refresh or render errors independently so a committed write never rejects as failed.
  try {
    await refresh()
  } catch (error) {
    reportAsyncError(error)
  }
}

function collection(name) {
  const encodedName = typeof name === 'string' ? encodeURIComponent(name) : ''
  return Object.freeze({
    async list() {
      assertName(name, 'collection')
      if (mode === 'local') return listCollection(await getLocalStore(), name)
      return request(`/data/collections/${encodedName}`)
    },
    async get(id) {
      assertName(name, 'collection')
      assertId(id)
      if (mode === 'local') {
        try {
          return getCollectionRecord(await getLocalStore(), name, id)
        } catch (error) {
          if (error instanceof DataError && error.code === 'RECORD_NOT_FOUND') return null
          throw error
        }
      }
      return request(`/data/collections/${encodedName}/${encodeURIComponent(id)}`, { allowRecordMissing: true })
    },
    async create(record) {
      assertName(name, 'collection')
      const clean = toJsonObject(record, 'record')
      const created =
        mode === 'local'
          ? createCollectionRecord(await getLocalStore(), name, clean, generateClientId)
          : await request(`/data/collections/${encodedName}`, { method: 'POST', body: clean })
      await notifyRenderers()
      return created
    },
    async update(id, patch) {
      assertName(name, 'collection')
      assertId(id)
      const clean = toJsonObject(patch, 'patch')
      const updated =
        mode === 'local'
          ? updateCollectionRecord(await getLocalStore(), name, id, clean)
          : await request(`/data/collections/${encodedName}/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: clean,
            })
      await notifyRenderers()
      return updated
    },
    async delete(id) {
      assertName(name, 'collection')
      assertId(id)
      if (mode === 'local') {
        deleteCollectionRecord(await getLocalStore(), name, id)
      } else {
        await request(`/data/collections/${encodedName}/${encodeURIComponent(id)}`, { method: 'DELETE' })
      }
      await notifyRenderers()
    },
  })
}

function singleton(name) {
  const encodedName = typeof name === 'string' ? encodeURIComponent(name) : ''
  return Object.freeze({
    async get() {
      assertName(name, 'singleton')
      if (mode === 'local') return getSingleton(await getLocalStore(), name)
      return request(`/data/singletons/${encodedName}`)
    },
    async update(patch) {
      assertName(name, 'singleton')
      const clean = toJsonObject(patch, 'patch')
      const updated =
        mode === 'local'
          ? updateSingleton(await getLocalStore(), name, clean)
          : await request(`/data/singletons/${encodedName}`, { method: 'PATCH', body: clean })
      await notifyRenderers()
      return updated
    },
  })
}

// JSON has no undefined, NaN, or Infinity, and would save null in their place.
function assertSendable(statement) {
  const { params } = statement
  for (const value of Array.isArray(params) ? params : Object.values(params ?? {})) {
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new DataError(400, `burrow.sql cannot send ${value}. Use null for an empty value.`, 'SQL_ERROR')
    }
  }
}

// The server runs one query at a time for each deploy, so calls wait here instead of timing out in its queue.
let lastQuery = Promise.resolve()

async function sql(query, params) {
  if (mode === 'local') {
    throw new DataError(400, 'burrow.sql works only on a page deployed with a database.', 'HOSTED_ONLY')
  }
  const statements = Array.isArray(query) ? query : [{ sql: query, params }]
  statements.forEach(assertSendable)
  // Serialized now, because the page can reuse its objects while this waits.
  const body = JSON.stringify(Array.isArray(query) ? { statements } : statements[0])
  const result = lastQuery.then(() => request('/sql', { method: 'POST', body }))
  lastQuery = result.catch(() => {})
  return result
}

async function sqlVersion() {
  if (mode === 'local') {
    throw new DataError(400, 'burrow.sqlVersion works only on a page deployed with a database.', 'HOSTED_ONLY')
  }
  return (await request('/sql')).version
}

async function mount(render) {
  if (typeof render !== 'function') throw new TypeError('burrow.mount expects a render function.')
  await domReady()
  let data
  let seq
  // Observe renderSeq without incrementing it so concurrent mounts neither
  // livelock each other nor cancel an in-flight post-write refresh.
  do {
    seq = renderSeq
    data = await snapshot()
  } while (seq !== renderSeq)
  renderers.add(render)
  try {
    await render(deepClone(data))
  } catch (error) {
    renderers.delete(render)
    throw error
  }
  return () => {
    renderers.delete(render)
  }
}

window.burrow = Object.freeze({
  DELETE: DELETE_MARKER,
  collection,
  mode,
  mount,
  refresh,
  singleton,
  snapshot,
  sql,
  sqlVersion,
})
