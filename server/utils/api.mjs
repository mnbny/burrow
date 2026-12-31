import { DataError } from '../dynamic-data-core.mjs'
import { readMeta } from './storage.mjs'

export function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  })
  res.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload) + '\n')
}

export function sendError(res, error) {
  if (res.headersSent || res.destroyed) return
  if (error instanceof DataError) {
    const { status, message, code } = error
    // Agents guess endpoints and overlook the Link header, so these answers name the guide in their text.
    const isWrongRequest = status === 404 || status === 405
    return sendJson(res, status, { error: isWrongRequest ? `${message} See /_burrow/readme.` : message, code })
  }
  console.error('request failed:', error)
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

/** Fails unless the deploy is live, open, and this request may use it. Call it again right before a commit. */
export function authorizeApiRequest(req, target) {
  const { slugDir, slugKey, isAuthorized } = target
  let meta
  try {
    meta = readMeta(slugDir)
  } catch {
    throw new DataError(404, 'Deploy not found.', 'DEPLOY_NOT_FOUND')
  }
  if (meta.maintenance) {
    throw new DataError(503, 'This page is being updated. Try again in a few minutes.', 'MAINTENANCE')
  }
  if (meta.password && !isAuthorized(req, slugKey, meta.password)) {
    throw new DataError(401, 'Authentication required. Reload to sign in, or see /_burrow/readme.', 'AUTH_REQUIRED')
  }
}

export function requireSameOrigin(req) {
  if (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin') {
    throw new DataError(403, 'Cross-origin request rejected.', 'FORBIDDEN_ORIGIN')
  }
}

function bodyTooLarge(limit) {
  return new DataError(413, `Request body exceeds ${limit / 1024} KiB limit.`, 'BODY_TOO_LARGE')
}

export function requireJsonBody(req, limit) {
  const mediaType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new DataError(415, 'Content-Type must be application/json.', 'UNSUPPORTED_MEDIA_TYPE')
  }
  if (Number(req.headers['content-length']) > limit) throw bodyTooLarge(limit)
}

/** Calls back with the complete body, and sends any error that the callback throws or rejects with. */
export function readBody(req, res, limit, onBody) {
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
    if (received > limit) {
      aborted = true
      sendError(res, bodyTooLarge(limit))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', async () => {
    if (aborted || res.headersSent || !req.complete) return
    try {
      await onBody(Buffer.concat(chunks))
    } catch (error) {
      sendError(res, error)
    }
  })
}
