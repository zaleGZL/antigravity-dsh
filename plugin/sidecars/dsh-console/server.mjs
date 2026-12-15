import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
if (
  !['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_SIDECAR_WEB_PORT'].every(
    (k) => process.env[k],
  )
)
  throw Error('需要 Antigravity 侧栏宿主')
const { SidecarApp } = await import('sidecar_sdk')
const app = new SidecarApp()
const runtime = new URL('../../runtime/', import.meta.url)
let node = process.env.AGY_DSH_NODE
if (!node)
  try {
    node = readFileSync(new URL('../.node-path', runtime), 'utf8').trim()
  } catch {}
function call(route, req) {
  return new Promise((resolve) => {
    const child = spawn(
      node || process.execPath,
      [fileURLToPath(new URL('cli/main.js', runtime)), 'panel', route],
      { stdio: ['pipe', 'pipe', 'ignore'], timeout: 30000 },
    )
    const input = { ...req, ...req?.query, ...req?.body }
    const fields = Object.fromEntries(Object.entries(input).filter(([, v]) => typeof v === 'string'))
    const parts = []
    child.stdout.on('data', (c) => parts.push(c))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(fields))
    child.once('error', () => resolve({ error: '无法启动运行时，请运行 doctor' }))
    child.once('close', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString()))
      } catch {
        resolve({ error: '请检查运行环境和安装状态' })
      }
    })
  })
}
app.page('/', () => readFileSync(new URL('index.html', import.meta.url), 'utf8'))
for (const verb of ['GET', 'POST']) {
  for (const route of verb === 'GET'
    ? ['options', 'status', 'sessions', 'diff', 'quota']
    : ['bind', 'rename', 'stop', 'exit']) {
    app.api('/api/' + route, (req) => call(route, req), verb)
  }
}
app.api('/healthz', () => ({ ok: true }), 'GET')
await app.run()
