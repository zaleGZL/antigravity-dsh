import { check, Failure, sleep } from './common.js'
import { active, type Binding, type StateStore } from './state.js'

export function intent(text: string, bound: boolean, explicit = false) {
  const user = text.trim()
  if (/^退出\s*\/dsh$/i.test(user)) return { action: 'exit' }
  const cmd = /^\/dsh(?:\s+([\s\S]*))?$/i.exec(user)
  if (cmd || (explicit && !bound)) return { action: 'select', pending: cmd ? cmd[1] : user }
  return { action: bound ? 'continue' : 'ignore' }
}
export function risk(prompt: string, declared?: string) {
  return (
    declared === 'high' ||
    /删除|重构|权限|先.{0,5}方案|跨模块|迁移|破坏|生产环境|\b(?:delete|drop|refactor|migrate|permission|truncate)\b/i.test(
      prompt,
    )
  )
}
export async function waitForLease(
  store: StateStore,
  b: Binding,
  rid: string,
  until: number,
  clock = Date.now,
  delay = sleep,
) {
  for (;;) {
    const r = store.run(b, rid)
    if (!active(r) || r.state === 'stopping') throw new Failure('CANCELLED', '用户取消', 130)
    if (store.acquire(b, rid)) return
    if (clock() >= until) throw new Failure('HINT_THREAD_LOCKED', '等待写权超时，请释放后重试或显式分叉', 4)
    store.update(b, rid, { stage: '等待写权' })
    await delay(Math.min(500, until - clock()))
  }
}
export function checkPending(store: StateStore, b: Binding, rid: string) {
  const r = store.run(b, rid)
  check(r.state === 'starting' && !r.attempted, '任务已取消或已发送')
  store.binding(b.conv, b.bid, b.revision)
}
