// Bundled for both Node and browser targets; keep this module free of platform-specific imports.

export const DELETE_MARKER = Object.freeze({ $burrow: 'delete' })

const MAX_JSON_DEPTH = 100
const STORE_VERSION = 1
const RESOURCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const FORBIDDEN_KEYS = new Set(['__proto__'])
const ALLOWED_CONFIG_KEYS = new Set(['collections', 'singletons', 'data'])

export class PersistenceError extends Error {
  constructor(status, message, code = 'BAD_REQUEST') {
    super(message)
    this.name = 'PersistenceError'
    this.status = status
    this.code = code
  }
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export const isValidResourceName = name =>
  typeof name === 'string' && RESOURCE_NAME.test(name) && !FORBIDDEN_KEYS.has(name)

export function isValidRecordId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 128 || id !== id.trim() || id === '.' || id === '..') {
    return false
  }
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c) return false
  }
  return true
}

const isDeleteMarker = value =>
  isPlainObject(value) &&
  Object.keys(value).length === 1 &&
  Object.hasOwn(value, '$burrow') &&
  value.$burrow === 'delete'

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value))
}

function assertSafeJson(value, label = 'value', depth = 0) {
  if (value === null || typeof value !== 'object') return
  if (depth > MAX_JSON_DEPTH) {
    throw new PersistenceError(400, `JSON nesting in ${label} exceeds maximum depth of ${MAX_JSON_DEPTH}.`, 'TOO_DEEP')
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJson(item, label, depth + 1)
    return
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new PersistenceError(400, `Forbidden key "${key}" in ${label}.`, 'FORBIDDEN_KEY')
    assertSafeJson(value[key], label, depth + 1)
  }
}

export function toJsonObject(value, label) {
  if (!isPlainObject(value)) throw new PersistenceError(400, `${label} must be a JSON object.`, 'INVALID_OBJECT')
  assertSafeJson(value, label)
  let cloned
  // Round-trip through JSON so local mode matches wire semantics (omitting undefined,
  // severing caller references, and normalizing values identically to JSON.parse).
  try {
    cloned = JSON.parse(JSON.stringify(value))
  } catch {
    throw new PersistenceError(400, `${label} must be JSON-serializable.`, 'INVALID_JSON')
  }
  if (!isPlainObject(cloned)) throw new PersistenceError(400, `${label} must be a JSON object.`, 'INVALID_OBJECT')
  assertSafeJson(cloned, label)
  return cloned
}

function normalizeNames(raw, kind) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new PersistenceError(400, `burrow-config "${kind}" must be an array of names.`)
  const seen = new Set()
  for (const name of raw) {
    if (!isValidResourceName(name)) {
      throw new PersistenceError(
        400,
        `Invalid ${kind.slice(0, -1)} name ${JSON.stringify(name)}. Use letters, digits, "_" or "-", starting with a letter or digit.`,
      )
    }
    if (seen.has(name)) throw new PersistenceError(400, `Duplicate ${kind.slice(0, -1)} name "${name}".`)
    seen.add(name)
  }
  return [...seen].sort()
}

export function normalizeConfig(raw, generateId) {
  if (!isPlainObject(raw)) throw new PersistenceError(400, 'burrow-config must be a JSON object.')
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new PersistenceError(400, `Forbidden key "${key}" in burrow-config.`, 'FORBIDDEN_KEY')
    }
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new PersistenceError(
        400,
        `Unknown burrow-config key "${key}". Allowed keys: collections, singletons, data.`,
      )
    }
  }

  const collections = normalizeNames(raw.collections, 'collections')
  const singletons = normalizeNames(raw.singletons, 'singletons')
  const collectionSet = new Set(collections)
  for (const name of singletons) {
    if (collectionSet.has(name)) {
      throw new PersistenceError(400, `Resource "${name}" cannot be declared as both a collection and a singleton.`)
    }
  }

  const rawData = raw.data === undefined ? {} : raw.data
  if (!isPlainObject(rawData)) throw new PersistenceError(400, 'burrow-config "data" must be a JSON object.')
  const singletonSet = new Set(singletons)
  for (const key of Object.keys(rawData)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new PersistenceError(400, `Forbidden key "${key}" in burrow-config data.`, 'FORBIDDEN_KEY')
    }
    if (!collectionSet.has(key) && !singletonSet.has(key)) {
      throw new PersistenceError(400, `Undeclared resource "${key}" in burrow-config data.`)
    }
  }

  const data = {}
  for (const name of collections) {
    const entries = Object.hasOwn(rawData, name) && rawData[name] !== undefined ? rawData[name] : []
    if (!Array.isArray(entries)) {
      throw new PersistenceError(400, `Initial data for collection "${name}" must be an array.`)
    }
    const ids = new Set()
    const normalized = []
    for (const entry of entries) {
      const record = toJsonObject(entry, `record in collection "${name}"`)
      let id
      if (record.id === undefined) {
        do {
          id = generateId()
        } while (ids.has(id))
      } else {
        if (!isValidRecordId(record.id)) {
          throw new PersistenceError(400, `Invalid record id in collection "${name}".`, 'INVALID_ID')
        }
        if (ids.has(record.id)) {
          throw new PersistenceError(400, `Duplicate record id "${record.id}" in collection "${name}".`, 'DUPLICATE_ID')
        }
        id = record.id
      }
      ids.add(id)
      normalized.push({ ...record, id })
    }
    data[name] = normalized
  }

  for (const name of singletons) {
    const entry = Object.hasOwn(rawData, name) && rawData[name] !== undefined ? rawData[name] : {}
    data[name] = toJsonObject(entry, `singleton "${name}"`)
  }

  return { version: STORE_VERSION, collections, singletons, data }
}

export function validateStoredStore(raw) {
  try {
    if (!isPlainObject(raw)) throw new Error('not object')
    if (raw.version !== STORE_VERSION) throw new Error('unsupported version')
    if (!Array.isArray(raw.collections) || !Array.isArray(raw.singletons) || !isPlainObject(raw.data)) {
      throw new Error('invalid structure')
    }
    const collections = normalizeNames(raw.collections, 'collections')
    const singletons = normalizeNames(raw.singletons, 'singletons')
    const declared = new Set([...collections, ...singletons])
    if (declared.size !== collections.length + singletons.length || Object.keys(raw.data).length !== declared.size) {
      throw new Error('mismatched data keys')
    }
    for (const name of collections) {
      if (!Object.hasOwn(raw.data, name)) throw new Error('missing collection')
      const entries = raw.data[name]
      if (!Array.isArray(entries)) throw new Error('invalid collection')
      const ids = new Set()
      for (const entry of entries) {
        if (!isPlainObject(entry) || !isValidRecordId(entry.id) || ids.has(entry.id)) {
          throw new Error('invalid record')
        }
        ids.add(entry.id)
      }
    }
    for (const name of singletons) {
      if (!Object.hasOwn(raw.data, name) || !isPlainObject(raw.data[name])) throw new Error('invalid singleton')
    }
    return { ...raw, collections, singletons }
  } catch {
    throw new PersistenceError(500, 'Data store is corrupt.', 'STORE_CORRUPT')
  }
}

export function contractsEqual(a, b) {
  return (
    a.collections.length === b.collections.length &&
    a.singletons.length === b.singletons.length &&
    a.collections.every((name, index) => name === b.collections[index]) &&
    a.singletons.every((name, index) => name === b.singletons[index])
  )
}

function getCollectionArray(store, name) {
  if (!isValidResourceName(name) || !store.collections.includes(name)) {
    throw new PersistenceError(404, `Unknown collection "${name}".`, 'COLLECTION_NOT_FOUND')
  }
  return store.data[name]
}

function getSingletonObject(store, name) {
  if (!isValidResourceName(name) || !store.singletons.includes(name)) {
    throw new PersistenceError(404, `Unknown singleton "${name}".`, 'SINGLETON_NOT_FOUND')
  }
  return store.data[name]
}

export function getSnapshot(store) {
  return deepClone(store.data)
}

export function listCollection(store, name) {
  return deepClone(getCollectionArray(store, name))
}

export function getCollectionRecord(store, name, id) {
  const list = getCollectionArray(store, name)
  if (!isValidRecordId(id)) throw new PersistenceError(400, 'Invalid record id.', 'INVALID_ID')
  const record = list.find(item => item.id === id)
  if (!record) throw new PersistenceError(404, `Record "${id}" not found in "${name}".`, 'RECORD_NOT_FOUND')
  return deepClone(record)
}

export function createCollectionRecord(store, name, input, generateId) {
  const list = getCollectionArray(store, name)
  const record = toJsonObject(input, 'record')
  const existingIds = new Set(list.map(item => item.id))
  let id
  if (record.id === undefined) {
    do {
      id = generateId()
    } while (existingIds.has(id))
  } else {
    if (!isValidRecordId(record.id)) throw new PersistenceError(400, 'Invalid record id.', 'INVALID_ID')
    if (existingIds.has(record.id)) {
      throw new PersistenceError(409, `Record "${record.id}" already exists in "${name}".`, 'DUPLICATE_ID')
    }
    id = record.id
  }
  const created = { ...record, id }
  list.push(created)
  return deepClone(created)
}

function applyShallowPatch(target, patch) {
  const next = { ...target }
  for (const key of Object.keys(patch)) {
    const value = patch[key]
    if (isDeleteMarker(value)) delete next[key]
    else next[key] = value
  }
  return next
}

export function updateCollectionRecord(store, name, id, input) {
  const list = getCollectionArray(store, name)
  if (!isValidRecordId(id)) throw new PersistenceError(400, 'Invalid record id.', 'INVALID_ID')
  const index = list.findIndex(item => item.id === id)
  if (index === -1) throw new PersistenceError(404, `Record "${id}" not found in "${name}".`, 'RECORD_NOT_FOUND')
  const patch = toJsonObject(input, 'patch')
  if (Object.hasOwn(patch, 'id') && patch.id !== id) {
    throw new PersistenceError(400, 'Cannot change or delete record id.', 'IMMUTABLE_ID')
  }
  const updated = applyShallowPatch(list[index], patch)
  updated.id = id
  list[index] = updated
  return deepClone(updated)
}

export function deleteCollectionRecord(store, name, id) {
  const list = getCollectionArray(store, name)
  if (!isValidRecordId(id)) throw new PersistenceError(400, 'Invalid record id.', 'INVALID_ID')
  const index = list.findIndex(item => item.id === id)
  if (index === -1) throw new PersistenceError(404, `Record "${id}" not found in "${name}".`, 'RECORD_NOT_FOUND')
  list.splice(index, 1)
  return { deleted: true, id }
}

export function getSingleton(store, name) {
  return deepClone(getSingletonObject(store, name))
}

export function updateSingleton(store, name, input) {
  const current = getSingletonObject(store, name)
  const patch = toJsonObject(input, 'patch')
  const updated = applyShallowPatch(current, patch)
  store.data[name] = updated
  return deepClone(updated)
}
