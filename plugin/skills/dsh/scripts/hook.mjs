import { run } from './launch.mjs'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
let result = {}
try {
  const p = JSON.parse(readFileSync(0, 'utf8'))
  if (
    p.conversationId &&
    (!p.hookEventName || p.hookEventName === 'PreInvocation') &&
    existsSync(join(process.env.AGY_DSH_HOME || join(homedir(), '.antigravity-dsh'), 'state.sqlite'))
  ) {
    const r = run('cli/main.js', ['hook', '--conv-id', 'conv-' + p.conversationId], {
      input: JSON.stringify(p),
      stdio: 'pipe',
      timeout: 3500,
      encoding: 'utf8',
    })
    if (r.status === 0) result = JSON.parse(r.stdout)
  }
} catch {}
process.stdout.write(JSON.stringify(result))
