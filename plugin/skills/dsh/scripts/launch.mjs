import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const root = new URL('../../../runtime/', import.meta.url)
export function run(entry, args, opts = {}) {
  let node = process.env.AGY_DSH_NODE
  if (!node)
    try {
      node = readFileSync(new URL('../.node-path', root), 'utf8').trim()
    } catch {}
  return spawnSync(node || process.execPath, [fileURLToPath(new URL(entry, root)), ...args], {
    stdio: 'inherit',
    ...opts,
  })
}
// Node resolves symlinks in import.meta.url, but argv may still contain the original path.
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = run('cli/main.js', process.argv.slice(2))
  if (result.error) console.error('无法启动 DSH 插件，请检查 AGY_DSH_NODE', result.error.message)
  process.exitCode = result.status ?? (result.signal === 'SIGINT' ? 130 : 1)
}
