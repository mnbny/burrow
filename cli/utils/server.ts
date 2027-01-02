import ansis from 'ansis'

export const serverArgs = {
  host: { description: 'Server URL (overrides BURROW_HOST)', type: 'string' },
  token: { description: 'Deploy token (overrides BURROW_TOKEN)', type: 'string' },
} as const

export const existingDeployArgs = {
  project: { description: 'First URL path segment of the deploy', required: true, type: 'string' },
  slug: { description: 'Second URL path segment of the deploy', required: true, type: 'string' },
  ...serverArgs,
} as const

type ServerArgs = {
  host?: string | undefined
  token?: string | undefined
}

type ExistingDeployArgs = ServerArgs & {
  project: string
  slug: string
}

type ManagementRequest = {
  headers?: Record<string, string>
  method?: 'DELETE' | 'PUT'
}

export function fail(message: string): never {
  console.error(ansis.red(message))
  process.exit(1)
}

export function resolveServer(args: ServerArgs) {
  const { host = process.env['BURROW_HOST'], token = process.env['BURROW_TOKEN'] } = args

  if (!host) fail('Set BURROW_HOST or pass --host.')
  if (!token) fail('Set BURROW_TOKEN or pass --token.')
  return { host: host.replace(/\/$/, ''), token }
}

/** Sends a request that needs the deploy token. Exits with the server's message if it refuses. */
export async function requestFromServer(args: ServerArgs, path: string, options?: ManagementRequest) {
  const { headers, method = 'GET' } = options ?? {}
  const { host, token } = resolveServer(args)
  const url = `${host}/_deploy${path}`
  try {
    const response = await fetch(url, { headers: { ...headers, authorization: `Bearer ${token}` }, method })
    // A dropped connection rejects here, so callers only ever get a complete body.
    const body = Buffer.from(await response.arrayBuffer())
    if (response.ok) return { body, headers: response.headers }
    const message = body.toString().trim()
    // A server without this route has nothing more specific to say.
    const hint = message === 'not found' ? '. The server may be too old for this command.' : ''
    fail(`Request failed (${response.status}): ${message}${hint}`)
  } catch (error) {
    fail(`Could not reach ${url}: ${(error as Error).message}`)
  }
}

/** Reads or changes something that belongs to an existing deploy. Exits with the server's message if it refuses. */
export function requestFromDeploy(args: ExistingDeployArgs, resource: string, options?: ManagementRequest) {
  const { project, slug } = args
  return requestFromServer(args, `/${encodeURIComponent(project)}/${encodeURIComponent(slug)}/${resource}`, options)
}
