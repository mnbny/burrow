import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'

import manifest from '../../package.json' with { type: 'json' }

const [arg] = process.argv.slice(2)
assert(arg, 'Pass the test server URL or --local.')

const run = promisify(execFile)
const cliPath = fileURLToPath(new URL('../../cli/burrow.mjs', import.meta.url))
const serverBundle = fileURLToPath(new URL('../../server/server.bundle.mjs', import.meta.url))
const composePath = fileURLToPath(new URL('./compose.yml', import.meta.url))
const token = 'test-token'

const isLocal = arg === '--local'

async function freePort() {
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

let host = arg
let localDataDir = null
let localChild = null

async function startLocalServer(port) {
  localChild = spawn(process.execPath, [serverBundle], {
    env: { ...process.env, DATA_DIR: localDataDir, DEPLOY_TOKENS: token, PORT: String(port) },
    stdio: 'ignore',
  })
  await waitReady(host)
}

async function stopLocalServer() {
  if (!localChild) return
  const child = localChild
  localChild = null
  if (child.exitCode === null) {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
  }
}

// Shared probe run inside the app container in Docker (to bypass nginx request
// buffering) and as a child process locally so both modes exercise the same
// staging-directory barrier.
const HALF_REPLACE_PROBE = `
const fs = require('node:fs')
const http = require('node:http')
const [appUrl, stagingRoot, token, version, b64] = process.argv.slice(1)
const archive = Buffer.from(b64, 'base64')
const splitAt = Math.floor(archive.length / 2)
const list = () => (fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : [])
const before = new Set(list())
let staged = false
const req = http.request(
  appUrl,
  {
    agent: false,
    method: 'PUT',
    headers: {
      authorization: 'Bearer ' + token,
      'content-length': archive.length,
      'x-burrow-version': version,
      'x-replace': '1',
    },
  },
  res => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', chunk => {
      text += chunk
    })
    res.on('end', () => {
      clearInterval(timer)
      if (!staged) {
        console.error('Upload ended before staging (' + res.statusCode + '): ' + text.trim())
        process.exit(1)
      }
      process.stdout.write(JSON.stringify({ status: res.statusCode, text: text.trim() }) + '\\n', () => {
        process.exit(0)
      })
    })
  },
)
req.on('error', err => {
  clearInterval(timer)
  console.error(err.message)
  process.exit(1)
})
req.write(archive.subarray(0, splitAt))
const deadline = Date.now() + 5000
const timer = setInterval(() => {
  if (list().some(name => !before.has(name))) {
    clearInterval(timer)
    staged = true
    process.stdout.write('STAGED\\n')
    process.stdin.resume()
    process.stdin.once('data', () => {
      process.stdin.pause()
      req.end(archive.subarray(splitAt))
    })
  } else if (Date.now() > deadline) {
    clearInterval(timer)
    req.destroy()
    console.error('Timed out waiting for staging directory')
    process.exit(1)
  }
}, 20)
`

let restartServer
let writeContainerFile
let readContainerFile
let listContainerDir

if (isLocal) {
  localDataDir = await mkdtemp(path.join(tmpdir(), 'burrow-dynamic-data-data-'))
  const port = await freePort()
  host = `http://127.0.0.1:${port}`
  await startLocalServer(port)
  restartServer = async () => {
    await stopLocalServer()
    await startLocalServer(port)
  }
  writeContainerFile = (relPath, content) => writeFile(path.join(localDataDir, relPath), content)
  readContainerFile = relPath => readFile(path.join(localDataDir, relPath), 'utf8')
  listContainerDir = async relPath => {
    try {
      return (await readdir(path.join(localDataDir, relPath))).sort()
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }
} else {
  restartServer = async () => {
    await run('docker', ['compose', '-f', composePath, 'restart', 'app'])
    await waitReady(host)
  }
  writeContainerFile = async (relPath, content) => {
    await run('docker', [
      'compose',
      '-f',
      composePath,
      'exec',
      '-T',
      'app',
      'node',
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
      `/data/${relPath}`,
      content,
    ])
  }
  readContainerFile = async relPath => {
    const { stdout } = await run('docker', [
      'compose',
      '-f',
      composePath,
      'exec',
      '-T',
      'app',
      'cat',
      `/data/${relPath}`,
    ])
    return stdout
  }
  listContainerDir = async relPath => {
    const { stdout } = await run('docker', [
      'compose',
      '-f',
      composePath,
      'exec',
      '-T',
      'app',
      'node',
      '-e',
      'const fs = require("node:fs"); try { console.log(JSON.stringify(fs.readdirSync(process.argv[1]).sort())) } catch (e) { if (e.code === "ENOENT") console.log("null"); else throw e }',
      `/data/${relPath}`,
    ])
    return JSON.parse(stdout)
  }
}

async function startInFlightReplace(slugPath, archive) {
  const probeArgs = [
    '-e',
    HALF_REPLACE_PROBE,
    `${isLocal ? host : 'http://127.0.0.1:8080'}/_deploy/${slugPath}`,
    isLocal ? path.join(localDataDir, '.staging') : '/data/.staging',
    token,
    manifest.version,
    archive.toString('base64'),
  ]
  const child = isLocal
    ? spawn(process.execPath, probeArgs, { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('docker', ['compose', '-f', composePath, 'exec', '-T', 'app', 'node', ...probeArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
  let stdout = ''
  let stderr = ''
  let resolveStaged
  let rejectStaged
  const staged = new Promise((resolve, reject) => {
    resolveStaged = resolve
    rejectStaged = reject
  })
  let stagedSeen = false
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdout += chunk
    if (!stagedSeen && stdout.includes('STAGED\n')) {
      stagedSeen = true
      resolveStaged()
    }
  })
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.once('error', err => {
      if (!stagedSeen) rejectStaged(err)
      reject(err)
    })
    child.once('close', code => {
      if (!stagedSeen) rejectStaged(new Error(`Half-replace probe exited before staging (${code}): ${stderr}`))
      if (code !== 0) return reject(new Error(`Half-replace probe failed (${code}): ${stderr}`))
      const lines = stdout.trim().split('\n')
      resolve(JSON.parse(lines[lines.length - 1]))
    })
  })
  exited.catch(() => {})
  await staged
  return {
    abort: () => child.kill('SIGTERM'),
    finish: () => {
      child.stdin.end('GO\n')
      return exited
    },
  }
}

const cli = async (target, args) => {
  const { stdout } = await run(process.execPath, [cliPath, 'deploy', target, '--project', 'dynamic-data', ...args], {
    env: { ...process.env, BURROW_HOST: host, BURROW_TOKEN: token },
  })
  return stdout.trim()
}

function buildReportHtml(config, versionLabel = 'v1') {
  const json = JSON.stringify(config).replace(/<\/script/gi, '<\\/script')
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Task Report (${versionLabel})</title>
  </head>
  <body>
    <h1 id="version">${versionLabel}</h1>
    <div id="mode"></div>
    <div id="sort"></div>
    <ul id="tasks"></ul>
    <div id="error"></div>
    <button id="add-task" type="button">Add task</button>
    <button id="toggle-sort" type="button">Toggle sort</button>
    <!-- <script id="burrow-config" type="application/json">{"collections":["commented"]}</script> -->
    <!-- <script id="burrow-config" type="application/json">{"collections":["bogus_comment"]}</script> --!>
    <template><script id="burrow-config" type="application/json">{"collections":["template_fake"]}</script></template>
    <noscript><script id="burrow-config" type="application/json">{"collections":["noscript_fake"]}</script></noscript>
    <textarea hidden><script id="burrow-config" type="application/json">{"collections":["textarea_fake"]}</script></textarea>
    <script id="burrow-config" type="application/json">${json}</script>
    <script src="${host}/_burrow/client.js"></script>
    <script>
      const render = data => {
        document.getElementById('mode').textContent = burrow.mode
        document.getElementById('sort').textContent = data.settings?.sort ?? ''
        const list = document.getElementById('tasks')
        list.replaceChildren(
          ...(data.tasks || []).map(task => {
            const li = document.createElement('li')
            li.dataset.id = task.id
            li.dataset.status = task.status || ''
            li.textContent = task.title + (task.note ? ' | ' + task.note : '')
            const toggle = document.createElement('button')
            toggle.type = 'button'
            toggle.className = 'toggle'
            toggle.textContent = task.status === 'done' ? 'Reopen' : 'Done'
            toggle.onclick = () =>
              burrow
                .collection('tasks')
                .update(task.id, { status: task.status === 'done' ? 'todo' : 'done' })
                .catch(err => {
                  document.getElementById('error').textContent = err.message
                })
            const del = document.createElement('button')
            del.type = 'button'
            del.className = 'delete'
            del.textContent = 'Delete'
            del.onclick = () =>
              burrow
                .collection('tasks')
                .delete(task.id)
                .catch(err => {
                  document.getElementById('error').textContent = err.message
                })
            li.append(' ', toggle, ' ', del)
            return li
          }),
        )
      }
      document.getElementById('add-task').onclick = () =>
        burrow
          .collection('tasks')
          .create({ title: 'New item', status: 'todo' })
          .catch(err => {
            document.getElementById('error').textContent = err.message
          })
      document.getElementById('toggle-sort').onclick = async () => {
        try {
          const settings = await burrow.singleton('settings').get()
          await burrow.singleton('settings').update({ sort: settings.sort === 'manual' ? 'alpha' : 'manual' })
        } catch (err) {
          document.getElementById('error').textContent = err.message
        }
      }
      window.__mountReady = burrow.mount(render).catch(err => {
        document.getElementById('error').textContent = err.message
        throw err
      })
    </script>
  </body>
</html>
`
}

const initialConfig = {
  collections: ['tasks'],
  singletons: ['settings'],
  data: {
    tasks: [
      {
        id: 'task-1',
        title: 'Review report',
        status: 'todo',
        note: '<!-- keep comment -->',
        meta: { owner: 'alice', priority: 1 },
      },
      { title: 'Auto id item', status: 'todo' },
    ],
    settings: { sort: 'manual', compact: false },
  },
}

const temp = await mkdtemp(path.join(tmpdir(), 'burrow-dynamic-data-'))
const browser = await chromium.launch()

try {
  const sdk = await fetch(`${host}/_burrow/client.js`)
  assert.equal(sdk.status, 200)
  assert.match(sdk.headers.get('content-type') || '', /text\/javascript/)
  assert.equal(sdk.headers.get('access-control-allow-origin'), '*')
  assert.equal(sdk.headers.get('cross-origin-resource-policy'), 'cross-origin')
  const etag = sdk.headers.get('etag')
  assert(etag)
  await sdk.body?.cancel()
  const notModified = await fetch(`${host}/_burrow/client.js`, { headers: { 'if-none-match': etag } })
  assert.equal(notModified.status, 304)
  const sdkHead = await fetch(`${host}/_burrow/client.js`, { method: 'HEAD' })
  assert.equal(sdkHead.status, 200)
  assert.equal(await sdkHead.text(), '')
  const missingBurrow = await fetch(`${host}/_burrow/missing`)
  assert.equal(missingBurrow.status, 404)
  const helpLink = '</_burrow/readme>; rel="help"'
  assert.equal(missingBurrow.headers.get('link'), helpLink)
  console.log('ok: public SDK serves with permissive headers and ETag validation')

  const readmeBytes = await readFile(new URL('../../README.md', import.meta.url))
  const readmeRes = await fetch(`${host}/_burrow/readme`)
  assert.equal(readmeRes.status, 200)
  assert.equal(readmeRes.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(readmeRes.headers.get('cache-control'), 'public, max-age=0, must-revalidate')
  assert.equal(readmeRes.headers.get('link'), helpLink)
  const readmeEtag = readmeRes.headers.get('etag')
  assert(readmeEtag)
  assert.deepEqual(Buffer.from(await readmeRes.arrayBuffer()), readmeBytes)
  const readmeHead = await fetch(`${host}/_burrow/readme`, { method: 'HEAD' })
  assert.equal(readmeHead.status, 200)
  assert.equal(readmeHead.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(readmeHead.headers.get('etag'), readmeEtag)
  assert.equal(await readmeHead.text(), '')
  const readmeNotModified = await fetch(`${host}/_burrow/readme`, { headers: { 'if-none-match': readmeEtag } })
  assert.equal(readmeNotModified.status, 304)
  assert.equal((await fetch(`${host}/_burrow/readme`, { method: 'POST' })).status, 405)
  console.log('ok: /_burrow/readme serves README.md with ETag, HEAD, 405 on POST, and Link header')

  const siteV1 = path.join(temp, 'site-v1')
  await mkdir(path.join(siteV1, 'sub'), { recursive: true })
  const reportHtml = buildReportHtml(initialConfig, 'v1')
  await writeFile(path.join(siteV1, 'index.html'), reportHtml)
  await writeFile(
    path.join(siteV1, 'sub', 'secondary.html'),
    `<!doctype html>
<html><body><div id="sec-count"></div>
<script src="${host}/_burrow/client.js"></script>
<script>
  window.__secReady = burrow.mount(data => {
    document.getElementById('sec-count').textContent = String(data.tasks.length)
  })
</script></body></html>`,
  )
  await writeFile(
    path.join(siteV1, 'dual-mount.html'),
    `<!doctype html>
<html><body>
<div id="view-a"></div>
<div id="view-b"></div>
<script src="${host}/_burrow/client.js"></script>
<script>
  window.__rendersA = 0
  window.__rendersB = 0
  window.__dualReady = Promise.all([
    burrow.mount(data => {
      window.__rendersA += 1
      document.getElementById('view-a').textContent = data.settings.sort
    }),
    burrow.mount(data => {
      window.__rendersB += 1
      document.getElementById('view-b').textContent = String(data.tasks.length)
    }),
  ])
</script></body></html>`,
  )

  const localContext = await browser.newContext()
  const localPage = await localContext.newPage()
  const localApiHits = []
  localPage.on('request', req => {
    if (req.url().includes('/_burrow/data')) localApiHits.push(req.url())
  })
  await localPage.goto(pathToFileURL(path.join(siteV1, 'index.html')).href)
  await localPage.evaluate(() => window.__mountReady)
  assert.equal(await localPage.locator('#mode').textContent(), 'local')
  assert.equal(await localPage.locator('[data-burrow-agent-note]').count(), 0)
  assert.equal(await localPage.locator('#sort').textContent(), 'manual')
  assert.equal(await localPage.locator('#tasks li').count(), 2)
  assert.match(await localPage.locator('#tasks li[data-id="task-1"]').textContent(), /<!-- keep comment -->/)

  const isolated = await localPage.evaluate(async () => {
    const list = await window.burrow.collection('tasks').list()
    list[0].title = 'MUTATED'
    list.push({ id: 'injected', title: 'bad' })
    const again = await window.burrow.collection('tasks').list()
    return again.length === 2 && again[0].title === 'Review report' && Boolean(again[1].id)
  })
  assert.equal(isolated, true)

  const localCrudOk = await localPage.evaluate(async () => {
    const updated = await window.burrow.collection('tasks').update('task-1', {
      assignee: null,
      ignored: undefined,
      meta: { owner: 'bob' },
      note: window.burrow.DELETE,
    })
    if (updated.assignee !== null || 'note' in updated || 'ignored' in updated) return false
    if (updated.meta.owner !== 'bob' || 'priority' in updated.meta) return false
    if (updated.title !== 'Review report') return false
    if ((await window.burrow.collection('tasks').get('does-not-exist')) !== null) return false
    let idRejected = false
    try {
      await window.burrow.collection('tasks').update('task-1', { id: 'renamed' })
    } catch {
      idRejected = true
    }
    if (!idRejected) return false
    let deep = 1
    for (let i = 0; i < 101; i++) deep = [deep]
    let depthCode = null
    try {
      await window.burrow.collection('tasks').create({ id: 'too-deep-local', v: deep })
    } catch (err) {
      depthCode = err.code
    }
    if (depthCode !== 'TOO_DEEP') return false
    let a = 0
    let b = 0
    const [offA, offB] = await Promise.all([
      window.burrow.mount(() => {
        a += 1
      }),
      window.burrow.mount(() => {
        b += 1
      }),
    ])
    offA()
    offB()
    return a === 1 && b === 1
  })
  assert.equal(localCrudOk, true)

  await localPage.locator('#add-task').click()
  await localPage.waitForFunction(() => document.querySelectorAll('#tasks li').length === 3)
  await localPage.locator('#toggle-sort').click()
  await localPage.waitForFunction(() => document.getElementById('sort').textContent === 'alpha')
  assert.equal(localApiHits.length, 0)
  assert.equal(await localPage.evaluate(() => localStorage.length), 0)

  await localPage.reload()
  await localPage.evaluate(() => window.__mountReady)
  assert.equal(await localPage.locator('#tasks li').count(), 2)
  assert.equal(await localPage.locator('#sort').textContent(), 'manual')
  await localContext.close()
  console.log('ok: local file:// page uses shared SDK in memory and reload resets embedded data')

  const alphaUrl = await cli(siteV1, ['--slug', 'alpha', '--replace'])
  const betaUrl = await cli(siteV1, ['--slug', 'beta', '--replace'])
  assert.equal(alphaUrl, `${host}/dynamic-data/alpha/`)
  assert.equal(betaUrl, `${host}/dynamic-data/beta/`)
  const alphaPageRes = await fetch(alphaUrl)
  assert.equal(alphaPageRes.status, 200)
  assert.equal(alphaPageRes.headers.get('link'), helpLink)
  await alphaPageRes.body?.cancel()
  assert.equal((await fetch(`${alphaUrl}.data.json`)).status, 404)
  assert.equal(await listContainerDir('dynamic-data/alpha/.data.json.backups'), null)
  const suffixedUrl = await cli(siteV1, ['--slug', 'alpha'])
  const suffixedSlug = new URL(suffixedUrl).pathname.split('/').filter(Boolean)[1]
  assert.equal(await listContainerDir('dynamic-data/alpha/.data.json.backups'), null)
  assert.equal(await listContainerDir(`dynamic-data/${suffixedSlug}/.data.json.backups`), null)

  const ctx1 = await browser.newContext()
  const page1 = await ctx1.newPage()
  await page1.goto(alphaUrl)
  await page1.evaluate(() => window.__mountReady)
  assert.equal(await page1.locator('#mode').textContent(), 'hosted')
  const agentNote = page1.locator('[data-burrow-agent-note]')
  const agentNoteText = await agentNote.textContent()
  assert.ok(agentNoteText.includes(`${alphaUrl}_burrow/data`))
  assert.ok(agentNoteText.includes('fetch()'))
  assert.ok(agentNoteText.includes('/_burrow/readme'))
  assert.ok((await agentNote.boundingBox()).width <= 1, 'agent note stays visually hidden')
  assert.equal(await page1.locator('#tasks li').count(), 2)
  assert.match(await page1.locator('#tasks li[data-id="task-1"]').textContent(), /<!-- keep comment -->/)

  await page1.locator('#tasks li[data-id="task-1"] .toggle').click()
  await page1.waitForFunction(() => document.querySelector('#tasks li[data-id="task-1"]').dataset.status === 'done')
  await page1.locator('#add-task').click()
  await page1.waitForFunction(() => document.querySelectorAll('#tasks li').length === 3)
  await page1.locator('#toggle-sort').click()
  await page1.waitForFunction(() => document.getElementById('sort').textContent === 'alpha')

  await page1.reload()
  await page1.evaluate(() => window.__mountReady)
  assert.equal(await page1.locator('#tasks li').count(), 3)
  assert.equal(await page1.locator('#tasks li[data-id="task-1"]').getAttribute('data-status'), 'done')
  assert.equal(await page1.locator('#sort').textContent(), 'alpha')

  const ctx2 = await browser.newContext()
  const page2 = await ctx2.newPage()
  await page2.goto(alphaUrl)
  await page2.evaluate(() => window.__mountReady)
  assert.equal(await page2.locator('#tasks li').count(), 3)
  assert.equal(await page2.locator('#tasks li[data-id="task-1"]').getAttribute('data-status'), 'done')
  assert.equal(await page2.locator('#sort').textContent(), 'alpha')

  await page2.goto(`${alphaUrl}sub/secondary.html`)
  await page2.evaluate(() => window.__secReady)
  assert.equal(await page2.locator('#sec-count').textContent(), '3')

  let dualSnapshotGets = 0
  const countDualGets = req => {
    if (req.method() === 'GET' && req.url().endsWith('/_burrow/data')) dualSnapshotGets += 1
  }
  page2.on('request', countDualGets)
  await page2.goto(`${alphaUrl}dual-mount.html`)
  await page2.evaluate(() => window.__dualReady)
  page2.off('request', countDualGets)
  assert.equal(await page2.locator('#view-a').textContent(), 'alpha')
  assert.equal(await page2.locator('#view-b').textContent(), '3')
  assert.equal(await page2.evaluate(() => window.__rendersA === 1 && window.__rendersB === 1), true)
  assert(dualSnapshotGets <= 2, `Expected <= 2 snapshot GETs for dual mount, got ${dualSnapshotGets}`)

  const heldGets = []
  let interceptActive = false
  await page2.route(`${alphaUrl}_burrow/data`, async route => {
    if (interceptActive && route.request().method() === 'GET') {
      await new Promise(resolve => heldGets.push(resolve))
    }
    await route.continue()
  })
  interceptActive = true
  const writePromise = page2.evaluate(() => window.burrow.singleton('settings').update({ sort: 'overlap-check' }))
  for (let attempt = 0; attempt < 100 && heldGets.length < 1; attempt++) await delay(20)
  assert.equal(heldGets.length, 1, 'Expected post-write refresh GET to be in flight')
  const lateMountPromise = page2.evaluate(async () => {
    let seen = null
    await window.burrow.mount(data => {
      seen = data.settings.sort
    })
    return seen
  })
  for (let attempt = 0; attempt < 100 && heldGets.length < 2; attempt++) await delay(20)
  assert.equal(heldGets.length, 2, 'Expected overlapping mount GET while refresh GET is pending')
  interceptActive = false
  while (heldGets.length) heldGets.shift()()
  await writePromise
  const lateView = await lateMountPromise
  const existingView = await page2.locator('#view-a').textContent()
  await page2.unroute(`${alphaUrl}_burrow/data`)
  assert.equal(existingView, 'overlap-check')
  assert.equal(lateView, 'overlap-check')
  await fetch(`${alphaUrl}_burrow/data/singletons/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sort: 'alpha' }),
  })

  await page2.goto(betaUrl)
  await page2.evaluate(() => window.__mountReady)
  assert.equal(await page2.locator('#tasks li').count(), 2)
  assert.equal(await page2.locator('#tasks li[data-id="task-1"]').getAttribute('data-status'), 'todo')
  assert.equal(await page2.locator('#sort').textContent(), 'manual')

  const pageErrors = []
  page2.on('pageerror', err => pageErrors.push(err.message))
  const writeSucceededDespiteRenderThrow = await page2.evaluate(async () => {
    await window.burrow
      .mount(() => {
        throw new Error('render boom')
      })
      .catch(() => {})
    let broken = false
    await window.burrow.mount(() => {
      if (broken) throw new Error('post-write render boom')
    })
    broken = true
    const created = await window.burrow.collection('tasks').create({ id: 'after-render-err', title: 'Saved' })
    return created.id === 'after-render-err'
  })
  assert.equal(writeSucceededDespiteRenderThrow, true)
  assert(pageErrors.some(msg => msg.includes('post-write render boom')))
  assert.equal(await (await fetch(`${betaUrl}_burrow/data/collections/tasks/after-render-err`)).status, 200)
  await ctx1.close()
  await ctx2.close()
  console.log('ok: hosted pages keep data across reloads and browsers, share slug DB, and isolate deploys')

  const betaApi = `${betaUrl}_burrow/data`
  const snapRes = await fetch(betaApi)
  assert.equal(snapRes.status, 200)
  assert.equal(snapRes.headers.get('access-control-allow-origin'), null)
  assert.equal(snapRes.headers.get('cache-control'), 'no-store')
  assert.equal(snapRes.headers.get('link'), helpLink)

  const createdRes = await fetch(`${betaApi}/collections/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'custom-1', title: 'Custom', note: 'drop me', nested: { a: 1, b: 2 } }),
  })
  assert.equal(createdRes.status, 201)
  const created = await createdRes.json()
  assert.equal(created.id, 'custom-1')

  const patchedRes = await fetch(`${betaApi}/collections/tasks/custom-1`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      assignee: null,
      nested: { a: 9 },
      note: { $burrow: 'delete' },
    }),
  })
  assert.equal(patchedRes.status, 200)
  const patched = await patchedRes.json()
  assert.deepEqual(patched, { id: 'custom-1', title: 'Custom', assignee: null, nested: { a: 9 } })

  const singletonPatch = await fetch(`${betaApi}/singletons/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ compact: { $burrow: 'delete' }, theme: null }),
  })
  assert.equal(singletonPatch.status, 200)
  assert.deepEqual(await singletonPatch.json(), { sort: 'manual', theme: null })

  const beforeRejections = await (await fetch(betaApi)).json()
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'custom-1', title: 'dup' }),
      })
    ).status,
    409,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks/custom-1`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'renamed' }),
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks/custom-1`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: { $burrow: 'delete' } }),
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"title":"bad","__proto__":{"polluted":true}}',
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{"title":"wrong ct"}',
      })
    ).status,
    415,
  )
  // 5986 sits near V8's stack limit, where an unguarded whole-store walk overflows on reread.
  const nestedJson = depth => `${'{"id":"deep-test","v":'}${'['.repeat(depth)}1${']'.repeat(depth)}}`
  for (const depth of [101, 5986]) {
    const deepRes = await fetch(`${betaApi}/collections/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: nestedJson(depth),
    })
    assert.equal(deepRes.status, 400, `Expected 400 for depth ${depth}`)
    assert.equal((await deepRes.json()).code, 'TOO_DEEP')
  }
  assert.equal((await fetch(betaApi)).status, 200)

  const preflight = await fetch(`${betaApi}/collections/tasks`, {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  })
  assert.equal(preflight.status, 405)
  assert.equal(preflight.headers.get('access-control-allow-origin'), null)
  assert.equal(preflight.headers.get('access-control-allow-methods'), null)

  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks/custom-1`, {
        method: 'DELETE',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    ).status,
    403,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks/custom-1`, {
        method: 'DELETE',
        headers: { 'sec-fetch-site': 'same-site' },
      })
    ).status,
    403,
  )
  assert.equal(
    (
      await fetch(`${betaApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'x'.repeat(270 * 1024) }),
      })
    ).status,
    413,
  )
  assert.equal((await fetch(`${betaApi}/collections/unknown`)).status, 404)
  assert.equal((await fetch(`${betaApi}/collections/tasks/missing`)).status, 404)
  assert.deepEqual(await (await fetch(betaApi)).json(), beforeRejections)

  assert.equal((await fetch(`${betaApi}/collections/tasks/custom-1`, { method: 'DELETE' })).status, 200)
  assert.equal((await fetch(`${betaApi}/collections/tasks/custom-1`)).status, 404)

  const nearLimitRes = await fetch(`${betaApi}/collections/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: `${'{"id":"depth-100","v":'}${'['.repeat(100)}1${']'.repeat(100)}}`,
  })
  assert.equal(nearLimitRes.status, 201)
  assert.equal((await fetch(`${betaApi}/collections/tasks/depth-100`)).status, 200)

  const namesSite = path.join(temp, 'names-site')
  await mkdir(namesSite)
  await writeFile(
    path.join(namesSite, 'index.html'),
    buildReportHtml({ collections: ['toString', 'constructor'], singletons: ['valueOf', 'prototype'] }, 'names'),
  )
  const namesUrl = await cli(namesSite, ['--slug', 'proto-names', '--replace'])
  const namesApi = `${namesUrl}_burrow/data`
  assert.deepEqual(await (await fetch(namesApi)).json(), {
    constructor: [],
    prototype: {},
    toString: [],
    valueOf: {},
  })
  const ordinaryKeysRes = await fetch(`${namesApi}/collections/toString`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'k1', constructor: 'alpha', prototype: 'v2 mockup', toString: 'ok' }),
  })
  assert.equal(ordinaryKeysRes.status, 201)
  assert.deepEqual(await (await fetch(`${namesApi}/collections/toString/k1`)).json(), {
    id: 'k1',
    constructor: 'alpha',
    prototype: 'v2 mockup',
    toString: 'ok',
  })
  assert.equal(
    (
      await fetch(`${namesApi}/singletons/prototype`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ constructor: 'ok', valueOf: 42 }),
      })
    ).status,
    200,
  )
  console.log('ok: collection/singleton CRUD, depth/name/key rules, CSRF/size guards, and rejection safety')

  function basic(creds) {
    return { authorization: `Basic ${Buffer.from(creds).toString('base64')}` }
  }
  const authErrorMessage = 'Authentication required. Reload to sign in, or see /_burrow/readme.'
  function backupNameRe(kind) {
    return new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.\\d{3}Z-${kind}-[0-9a-f]{8}\\.json$`)
  }

  const secretUrl = await cli(siteV1, ['--slug', 'secret', '--replace', '--password', 'pass1'])
  const secretApi = `${secretUrl}_burrow/data`
  const unauthHtmlAccept = await fetch(secretApi, { headers: { accept: 'text/html' } })
  assert.equal(unauthHtmlAccept.status, 401)
  assert.equal(unauthHtmlAccept.headers.get('link'), helpLink)
  assert.equal(unauthHtmlAccept.headers.get('www-authenticate'), null)
  assert.match(unauthHtmlAccept.headers.get('content-type') || '', /application\/json/)
  assert.deepEqual(await unauthHtmlAccept.json(), { error: authErrorMessage, code: 'AUTH_REQUIRED' })

  const signInRes = await fetch(secretUrl, { headers: { accept: 'text/html' } })
  assert.equal(signInRes.status, 401)
  assert.equal(signInRes.headers.get('link'), helpLink)
  assert.equal(signInRes.headers.get('www-authenticate'), null)
  assert.match(await signInRes.text(), /<link rel="help" href="\/_burrow\/readme"/)

  const bare401Res = await fetch(secretUrl)
  assert.equal(bare401Res.status, 401)
  assert.equal(bare401Res.headers.get('link'), helpLink)
  assert.equal(bare401Res.headers.get('www-authenticate'), null)
  assert.equal(await bare401Res.text(), 'auth required; send the password with Basic auth, see /_burrow/readme\n')

  for (const creds of [':pass1', 'agent:pass1']) {
    const basicGet = await fetch(secretApi, { headers: basic(creds) })
    assert.equal(basicGet.status, 200)
    assert.equal(basicGet.headers.get('set-cookie'), null)
    assert.equal(basicGet.headers.get('www-authenticate'), null)
    assert.equal((await basicGet.json()).tasks.length, 2)
  }
  const basicPatch = await fetch(`${secretApi}/singletons/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...basic(':pass1') },
    body: JSON.stringify({ sort: 'basic-ok' }),
  })
  assert.equal(basicPatch.status, 200)
  assert.equal(basicPatch.headers.get('set-cookie'), null)
  assert.equal(basicPatch.headers.get('www-authenticate'), null)
  assert.equal((await basicPatch.json()).sort, 'basic-ok')
  await fetch(`${secretApi}/singletons/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...basic(':pass1') },
    body: JSON.stringify({ sort: 'manual' }),
  })
  const wrongBasic = await fetch(secretApi, { headers: basic(':wrong') })
  assert.equal(wrongBasic.status, 401)
  assert.equal(wrongBasic.headers.get('www-authenticate'), null)
  assert.deepEqual(await wrongBasic.json(), { error: authErrorMessage, code: 'AUTH_REQUIRED' })
  const crossSiteBasic = await fetch(`${secretApi}/singletons/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site', ...basic(':pass1') },
    body: JSON.stringify({ sort: 'evil' }),
  })
  assert.equal(crossSiteBasic.status, 403)
  assert.equal((await crossSiteBasic.json()).code, 'FORBIDDEN_ORIGIN')
  assert.equal(
    (
      await fetch(`${secretApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'unauthorized' }),
      })
    ).status,
    401,
  )

  const authCtx = await browser.newContext()
  const authPage = await authCtx.newPage()
  await authPage.goto(secretUrl)
  assert.equal(await authPage.locator('[name="username"]').count(), 0)
  await authPage.getByLabel('Password').fill('pass1')
  await authPage.getByRole('button', { name: 'Continue' }).click()
  await authPage.waitForURL(secretUrl)
  await authPage.evaluate(() => window.__mountReady)
  await authPage.locator('#add-task').click()
  await authPage.waitForFunction(() => document.querySelectorAll('#tasks li').length === 3)
  await authCtx.close()

  const aliceLogin = await fetch(secretUrl, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ password: 'pass1' }),
  })
  assert.equal(aliceLogin.status, 303)
  const aliceCookie = aliceLogin.headers.get('set-cookie').split(';')[0]
  assert.equal((await fetch(secretApi, { headers: { cookie: aliceCookie } })).status, 200)

  await cli(siteV1, ['--slug', 'secret', '--replace', '--password', 'pass2'])
  assert.equal((await fetch(secretApi, { headers: { cookie: aliceCookie } })).status, 401)
  assert.equal((await fetch(secretApi, { headers: basic(':pass1') })).status, 401)
  assert.equal((await fetch(secretApi, { headers: basic(':pass2') })).status, 200)

  const bobLogin = await fetch(secretUrl, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ password: 'pass2' }),
  })
  assert.equal(bobLogin.status, 303)
  const bobCookie = bobLogin.headers.get('set-cookie').split(';')[0]
  const bobSnap = await (await fetch(secretApi, { headers: { cookie: bobCookie } })).json()
  assert.equal(bobSnap.tasks.length, 3)

  const secretBackups = await listContainerDir('dynamic-data/secret/.data.json.backups')
  assert.equal(secretBackups?.length, 1)
  assert.match(secretBackups[0], backupNameRe('replace'))
  for (const authHeaders of [{ cookie: bobCookie }, basic(':pass2')]) {
    assert.equal((await fetch(`${secretUrl}.data.json.backups`, { headers: authHeaders })).status, 404)
    assert.equal(
      (await fetch(`${secretUrl}.data.json.backups/${secretBackups[0]}`, { headers: authHeaders })).status,
      404,
    )
  }

  const slowPayload = Buffer.from(JSON.stringify({ sort: 'stale-write' }))
  const slowReq = http.request(`${secretApi}/singletons/settings`, {
    method: 'PATCH',
    headers: {
      'content-length': slowPayload.length,
      'content-type': 'application/json',
      cookie: bobCookie,
    },
  })
  const slowDone = new Promise((resolve, reject) => {
    slowReq.on('error', reject)
    slowReq.on('response', response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
  })
  await new Promise(resolve => slowReq.write(slowPayload.subarray(0, 10), resolve))
  await delay(100)
  await cli(siteV1, ['--slug', 'secret', '--replace', '--password', 'pass3'])
  slowReq.end(slowPayload.subarray(10))
  assert.equal(await slowDone, 401)

  const carolLogin = await fetch(secretUrl, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ password: 'pass3' }),
  })
  const carolCookie = carolLogin.headers.get('set-cookie').split(';')[0]
  const carolSnap = await (await fetch(secretApi, { headers: { cookie: carolCookie } })).json()
  assert.equal(carolSnap.settings.sort, 'manual', 'Slow pre-rotation write must not commit after credential change')

  // Proxies without Host preservation rewrite Host (e.g. app:8080) while browser Origin stays public.
  const proxyPayload = Buffer.from(JSON.stringify({ sort: 'proxied' }))
  const proxyWriteStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      `${secretApi}/singletons/settings`,
      {
        method: 'PATCH',
        headers: {
          'content-length': proxyPayload.length,
          'content-type': 'application/json',
          cookie: carolCookie,
          host: 'app:8080',
          origin: 'https://static.example.com',
          'sec-fetch-site': 'same-origin',
        },
      },
      response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      },
    )
    req.on('error', reject)
    req.end(proxyPayload)
  })
  assert.equal(proxyWriteStatus, 200)
  assert.equal(
    (await (await fetch(`${secretApi}/singletons/settings`, { headers: { cookie: carolCookie } })).json()).sort,
    'proxied',
  )
  console.log(
    'ok: auth protects data API, credential change revokes sessions, proxy Host rewrites work, and slow writes cannot bypass rotation',
  )

  await restartServer()
  const afterRestart = await (await fetch(`${alphaUrl}_burrow/data`)).json()
  assert.equal(afterRestart.tasks.length, 3)
  assert.equal(afterRestart.settings.sort, 'alpha')
  assert.equal((await fetch(`${betaApi}/collections/tasks/depth-100`)).status, 200)
  await cli(siteV1, ['--slug', 'beta', '--replace'])
  assert.equal((await fetch(`${betaApi}/collections/tasks/depth-100`)).status, 200)

  const siteV2 = path.join(temp, 'site-v2')
  await mkdir(siteV2)
  await writeFile(
    path.join(siteV2, 'index.html'),
    buildReportHtml(
      {
        singletons: ['settings'],
        collections: ['tasks'],
        data: {
          tasks: [{ id: 'fresh-default', title: 'Should be ignored', status: 'todo' }],
          settings: { sort: 'ignored' },
        },
      },
      'v2',
    ),
  )
  await writeFile(
    path.join(siteV2, '.data.json'),
    JSON.stringify({ version: 1, collections: ['tasks'], singletons: ['settings'], data: { tasks: [], settings: {} } }),
  )
  await writeFile(path.join(siteV2, '.data.json.tmp.evil'), 'hijack')
  await mkdir(path.join(siteV2, '.data.json.backups'), { recursive: true })
  await writeFile(path.join(siteV2, '.data.json.backups', 'planted.json'), '{"planted":true}')
  const alphaPreReplaceRaw = await readContainerFile('dynamic-data/alpha/.data.json')
  await cli(siteV2, ['--slug', 'alpha', '--replace'])
  const alphaBackups = await listContainerDir('dynamic-data/alpha/.data.json.backups')
  assert.equal(alphaBackups?.length, 1)
  assert.match(alphaBackups[0], backupNameRe('replace'))
  assert.equal(await readContainerFile(`dynamic-data/alpha/.data.json.backups/${alphaBackups[0]}`), alphaPreReplaceRaw)
  assert.match(await (await fetch(alphaUrl)).text(), /<h1 id="version">v2<\/h1>/)
  const afterReplace = await (await fetch(`${alphaUrl}_burrow/data`)).json()
  assert.equal(afterReplace.tasks.length, 3)
  assert.equal(afterReplace.settings.sort, 'alpha')
  assert.equal(
    afterReplace.tasks.some(task => task.id === 'fresh-default'),
    false,
  )

  const staticSite = path.join(temp, 'static-site')
  await mkdir(path.join(staticSite, '.data.json'), { recursive: true })
  await mkdir(path.join(staticSite, '.data.json.backups'), { recursive: true })
  await writeFile(path.join(staticSite, 'index.html'), '<h1>Static only</h1>\n')
  await writeFile(path.join(staticSite, '.data.json', 'nested'), 'hijack')
  await writeFile(path.join(staticSite, '.data.json.backups', 'planted.json'), '{"planted":true}')
  const staticUrl = await cli(staticSite, ['--slug', 'static-slug', '--replace'])
  assert.equal((await fetch(`${staticUrl}_burrow/data`)).status, 404)
  assert.equal(await listContainerDir('dynamic-data/static-slug/.data.json.backups'), null)

  const hugeSite = path.join(temp, 'huge-site')
  await mkdir(hugeSite)
  await writeFile(
    path.join(hugeSite, 'index.html'),
    buildReportHtml({
      collections: ['tasks'],
      data: { tasks: [{ id: 'big', body: 'a'.repeat(5 * 1024 * 1024 + 1024) }] },
    }),
  )
  await assert.rejects(cli(hugeSite, ['--slug', 'too-large-store', '--replace']), err => /5 MiB/.test(err.stderr))

  await cli(siteV1, ['--slug', 'static-slug', '--replace'])
  assert.equal((await (await fetch(`${staticUrl}_burrow/data`)).json()).tasks.length, 2)
  assert.equal(await listContainerDir('dynamic-data/static-slug/.data.json.backups'), null)

  const singleFile = path.join(temp, 'report.html')
  await writeFile(singleFile, reportHtml)
  const singleUrl = await cli(singleFile, ['--slug', 'single-report', '--replace'])
  assert.equal(singleUrl, `${host}/dynamic-data/single-report/report.html`)
  assert.equal((await (await fetch(`${host}/dynamic-data/single-report/_burrow/data`)).json()).tasks.length, 2)

  const multiConfig = path.join(temp, 'multi-config')
  await mkdir(multiConfig)
  await writeFile(path.join(multiConfig, 'index.html'), reportHtml)
  await writeFile(path.join(multiConfig, 'other.html'), reportHtml)
  await assert.rejects(cli(multiConfig, ['--slug', 'multi', '--replace']), err =>
    /Multiple root HTML files define burrow-config/.test(err.stderr),
  )
  console.log('ok: restart survival, --replace data preservation, reserved file scrubbing, and HTML config rules')

  await assert.rejects(cli(siteV1, ['--slug', 'alpha', '--reset-data']), err =>
    /--reset-data requires --replace/.test(err.stderr),
  )
  const rawBadReset = await fetch(`${host}/_deploy/dynamic-data/alpha`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'x-burrow-version': manifest.version,
      'x-reset-data': '1',
    },
    body: '',
  })
  assert.equal(rawBadReset.status, 400)

  const changedContract = path.join(temp, 'changed-contract')
  await mkdir(changedContract)
  await writeFile(
    path.join(changedContract, 'index.html'),
    buildReportHtml(
      {
        collections: ['tasks', 'notes'],
        singletons: ['settings'],
        data: {
          tasks: [{ id: 'reset-1', title: 'Reset task', status: 'todo' }],
          notes: [{ id: 'note-1', text: 'Fresh note' }],
          settings: { sort: 'newest' },
        },
      },
      'v3',
    ),
  )
  await assert.rejects(cli(changedContract, ['--slug', 'alpha', '--replace']), err => /--reset-data/.test(err.stderr))
  await assert.rejects(cli(staticSite, ['--slug', 'alpha', '--replace']), err => /--reset-data/.test(err.stderr))
  assert.deepEqual(await listContainerDir('dynamic-data/alpha/.data.json.backups'), alphaBackups)
  assert.match(await (await fetch(alphaUrl)).text(), /<h1 id="version">v2<\/h1>/)
  assert.deepEqual(await (await fetch(`${alphaUrl}_burrow/data`)).json(), afterReplace)

  const alphaPreResetRaw = await readContainerFile('dynamic-data/alpha/.data.json')
  await cli(changedContract, ['--slug', 'alpha', '--replace', '--reset-data'])
  const alphaBackupsAfterReset = await listContainerDir('dynamic-data/alpha/.data.json.backups')
  assert.equal(alphaBackupsAfterReset?.length, 2)
  assert(alphaBackupsAfterReset.includes(alphaBackups[0]))
  const resetBackupName = alphaBackupsAfterReset.find(name => name !== alphaBackups[0])
  assert.match(resetBackupName, backupNameRe('reset'))
  assert.equal(await readContainerFile(`dynamic-data/alpha/.data.json.backups/${resetBackupName}`), alphaPreResetRaw)
  assert.match(await (await fetch(alphaUrl)).text(), /<h1 id="version">v3<\/h1>/)
  const afterReset = await (await fetch(`${alphaUrl}_burrow/data`)).json()
  assert.equal(afterReset.tasks.length, 1)
  assert.equal(afterReset.tasks[0].id, 'reset-1')
  assert.equal(afterReset.notes[0].id, 'note-1')
  assert.equal(afterReset.settings.sort, 'newest')

  const corruptSlug = await cli(siteV1, ['--slug', 'corrupt-check', '--replace'])
  await writeContainerFile('dynamic-data/corrupt-check/.data.json', '{not valid json')
  assert.equal((await fetch(`${corruptSlug}_burrow/data`)).status, 500)
  assert.equal(await readContainerFile('dynamic-data/corrupt-check/.data.json'), '{not valid json')
  await assert.rejects(cli(siteV1, ['--slug', 'corrupt-check', '--replace']), err => /corrupt/.test(err.stderr))
  assert.equal(await listContainerDir('dynamic-data/corrupt-check/.data.json.backups'), null)
  await cli(siteV1, ['--slug', 'corrupt-check', '--replace', '--reset-data'])
  assert.equal((await (await fetch(`${corruptSlug}_burrow/data`)).json()).tasks.length, 2)
  const corruptBackups1 = await listContainerDir('dynamic-data/corrupt-check/.data.json.backups')
  assert.equal(corruptBackups1?.length, 1)
  assert.match(corruptBackups1[0], backupNameRe('reset'))
  assert.equal(
    await readContainerFile(`dynamic-data/corrupt-check/.data.json.backups/${corruptBackups1[0]}`),
    '{not valid json',
  )

  await cli(staticSite, ['--slug', 'corrupt-check', '--replace', '--reset-data'])
  assert.equal((await fetch(`${corruptSlug}_burrow/data`)).status, 404)
  const corruptBackups2 = await listContainerDir('dynamic-data/corrupt-check/.data.json.backups')
  assert.equal(corruptBackups2?.length, 2)
  assert(corruptBackups2.includes(corruptBackups1[0]))
  assert(!corruptBackups2.includes('planted.json'))
  await cli(staticSite, ['--slug', 'corrupt-check', '--replace'])
  assert.deepEqual(await listContainerDir('dynamic-data/corrupt-check/.data.json.backups'), corruptBackups2)
  console.log('ok: contract conflict protection, --reset-data lifecycle, corrupt store handling, and data backups')

  const failCtx = await browser.newContext()
  const failPage = await failCtx.newPage()
  await failPage.route('**/_burrow/data', route =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'simulated outage', code: 'SERVER_ERROR' }),
    }),
  )
  await failPage.goto(alphaUrl)
  await failPage.waitForFunction(() => document.getElementById('error').textContent.includes('simulated outage'))
  assert.equal(await failPage.locator('#tasks li').count(), 0)
  await failCtx.close()
  console.log('ok: hosted API failures reject cleanly without falling back to embedded data')

  const concUrl = await cli(siteV1, ['--slug', 'concurrent', '--replace'])
  const concApi = `${concUrl}_burrow/data`
  const parallelCreates = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      fetch(`${concApi}/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: `p-${index}`, title: `Parallel ${index}` }),
      }),
    ),
  )
  for (const res of parallelCreates) assert.equal(res.status, 201)
  const afterParallel = await (await fetch(`${concApi}/collections/tasks`)).json()
  assert.equal(afterParallel.length, 14)

  // Gzip via Node rather than `tar -cz` stdout so macOS bsdtar's 10 KiB trailing NUL
  // padding cannot put the entire gzip stream inside the first half.
  const { stdout: rawTar } = await run('tar', ['-c', '-C', siteV2, '.'], { encoding: 'buffer' })
  const replaceArchive = gzipSync(rawTar)
  const inFlight = await startInFlightReplace('dynamic-data/concurrent', replaceArchive)
  let replaceOutcome
  try {
    assert.match(await (await fetch(concUrl)).text(), /<h1 id="version">v1<\/h1>/)
    const raceWrite = await fetch(`${concApi}/collections/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'race-task', title: 'During replace' }),
    })
    assert.equal(raceWrite.status, 201)
    assert.equal((await fetch(`${concApi}/collections/tasks/race-task`)).status, 200)
    replaceOutcome = await inFlight.finish()
  } catch (error) {
    inFlight.abort()
    throw error
  }
  assert.equal(replaceOutcome.status, 200)
  assert.equal(replaceOutcome.text, '/dynamic-data/concurrent/')
  assert.match(await (await fetch(concUrl)).text(), /<h1 id="version">v2<\/h1>/)
  const afterRace = await (await fetch(`${concApi}/collections/tasks`)).json()
  assert(
    afterRace.some(task => task.id === 'race-task'),
    'Committed write during an in-flight --replace must survive publication',
  )
  const concBackups = await listContainerDir('dynamic-data/concurrent/.data.json.backups')
  assert.equal(concBackups?.length, 1)
  assert.match(concBackups[0], backupNameRe('replace'))
  const concBackupData = JSON.parse(
    await readContainerFile(`dynamic-data/concurrent/.data.json.backups/${concBackups[0]}`),
  )
  assert(
    concBackupData.data.tasks.some(task => task.id === 'race-task'),
    'Replacement backup must include writes committed right before publication',
  )
  console.log('ok: concurrent writes and writes during an in-flight --replace preserve all committed data')

  const expiringUrl = await cli(siteV1, ['--slug', 'fleeting-data', '--replace'])
  assert.equal(
    (
      await fetch(`${expiringUrl}_burrow/data/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Will expire' }),
      })
    ).status,
    201,
  )
  await cli(siteV1, ['--slug', 'fleeting-data', '--replace', '--expires', '0.00002'])
  assert.equal((await listContainerDir('dynamic-data/fleeting-data/.data.json.backups'))?.length, 1)
  await delay(3000)
  await restartServer()
  assert.equal((await fetch(expiringUrl)).status, 404)
  assert.equal((await fetch(`${expiringUrl}_burrow/data`)).status, 404)
  assert.equal(await listContainerDir('dynamic-data/fleeting-data'), null)
  assert.equal(
    (
      await fetch(`${expiringUrl}_burrow/data/collections/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Should not recreate' }),
      })
    ).status,
    404,
  )
  assert.equal((await fetch(`${expiringUrl}_burrow/data`)).status, 404)
  console.log('ok: expiry removes saved data and data requests never recreate expired deploys')
} finally {
  await browser.close()
  await stopLocalServer()
  if (localDataDir) await rm(localDataDir, { recursive: true, force: true })
  await rm(temp, { recursive: true, force: true })
}
