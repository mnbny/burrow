import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cliPath = fileURLToPath(new URL('../../cli/burrow.mjs', import.meta.url))
const serverBundle = fileURLToPath(new URL('../../server/server.bundle.mjs', import.meta.url))
const composePath = fileURLToPath(new URL('./compose.yml', import.meta.url))

export const token = 'test-token'

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function waitReady(baseUrl) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${baseUrl}/`).catch(() => null)
    if (response) {
      await response.body?.cancel()
      if (response.status === 404) return
    }
    await delay(100)
  }
  assert.fail(`Server at ${baseUrl} never became ready`)
}

async function startLocalServer() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'burrow-test-data-'))
  const port = await freePort()
  const host = `http://127.0.0.1:${port}`
  let child

  async function start() {
    child = spawn(process.execPath, [serverBundle], {
      env: { ...process.env, DATA_DIR: dataDir, DEPLOY_TOKENS: token, PORT: String(port) },
      stdio: 'ignore',
    })
    await waitReady(host)
  }

  async function stop() {
    if (child.exitCode !== null) return
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
  }

  await start()
  return {
    appHost: host,
    dataDir,
    host,
    isLocal: true,
    async close() {
      await stop()
      await rm(dataDir, { recursive: true, force: true })
    },
    async listDir(relPath) {
      try {
        return (await readdir(path.join(dataDir, relPath))).sort()
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },
    readText: relPath => readFile(path.join(dataDir, relPath), 'utf8'),
    async restart() {
      await stop()
      await start()
    },
    spawnNode: args => spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] }),
    writeText: (relPath, content) => writeFile(path.join(dataDir, relPath), content),
  }
}

function useContainer(host) {
  const exec = ['compose', '-f', composePath, 'exec', '-T', 'app']
  return {
    appHost: 'http://127.0.0.1:8080',
    dataDir: '/data',
    host,
    isLocal: false,
    async close() {
      // The harness that started the container removes it.
    },
    async listDir(relPath) {
      const script =
        'const fs = require("node:fs"); try { console.log(JSON.stringify(fs.readdirSync(process.argv[1]).sort())) } catch (e) { if (e.code === "ENOENT") console.log("null"); else throw e }'
      const { stdout } = await run('docker', [...exec, 'node', '-e', script, `/data/${relPath}`])
      return JSON.parse(stdout)
    },
    async readText(relPath) {
      const { stdout } = await run('docker', [...exec, 'cat', `/data/${relPath}`])
      return stdout
    },
    async restart() {
      await run('docker', ['compose', '-f', composePath, 'restart', 'app'])
      await waitReady(host)
    },
    spawnNode: args => spawn('docker', [...exec, 'node', ...args], { stdio: ['pipe', 'pipe', 'pipe'] }),
    async writeText(relPath, content) {
      const script = 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])'
      await run('docker', [...exec, 'node', '-e', script, `/data/${relPath}`, content])
    },
  }
}

/**
 * Starts the server bundle for --local, or uses the container behind the given URL. appHost and dataDir are how
 * code started with spawnNode reaches the server.
 */
export function openTestServer(arg) {
  assert(arg, 'Pass the test server URL or --local.')
  return arg === '--local' ? startLocalServer() : useContainer(arg)
}

export async function runCli(host, args, stream = 'stdout') {
  const output = await run(process.execPath, [cliPath, ...args], {
    env: { ...process.env, BURROW_HOST: host, BURROW_TOKEN: token },
  })
  return output[stream].trim()
}
