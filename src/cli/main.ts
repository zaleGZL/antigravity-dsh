import { args, help } from './args.js'
import { doctor } from './doctor.js'
import { Failure, redact, supported, check } from '../core/common.js'
async function main() {
  const a = args(process.argv.slice(2))
  if (a.cmd === 'help' || a.has('help')) return help
  if (a.cmd === 'doctor') return doctor()
  check(supported(process.versions.node), '需要 Node ^24.22.3 或 >=26.13.1，请设置 AGY_DSH_NODE')
  const { command } = await import('./commands.js')
  const { StateStore } = await import('../core/state.js')
  const db = new StateStore()
  try {
    const result = await command(a, db)
    if (result && 'exit' in result && typeof result.exit === 'number') process.exitCode = result.exit
    return result
  } finally {
    db.db.close()
  }
}
try {
  const result = await main()
  console.log(typeof result === 'string' ? result : JSON.stringify(result))
} catch (err) {
  const e = err instanceof Failure ? err : new Failure('ERROR', redact(String(err)).slice(0, 800), 1)
  console.log(JSON.stringify({ code: e.code, error: redact(e.message) }))
  process.exitCode = e.exit
}
