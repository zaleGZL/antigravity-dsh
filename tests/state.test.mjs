import test from 'node:test'
import assert from 'node:assert/strict'
import { StateStore, conversation, notify } from '../plugin/runtime/core/state.js'
import { intent, risk, waitForLease } from '../plugin/runtime/core/workflow.js'
import { fixture } from './fixture.mjs'
import { writeFileSync, symlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
function state(t) {
  const { root, dir } = fixture(t),
    db = new StateStore(join(root, 'store'))
  const target = { workspace: dir, root, mode: 'delegate', session: 's' }
  const a = db.bind('a', target)
  const b = db.bind('b', { ...target, session: 'other' }).binding
  return { db, root, dir, target, a: a.binding, receipt: a.receipt, b }
}
test('A01 开启、重选与仅当前对话回执', (t) => {
  const { db, receipt, a, b, target } = state(t)
  assert.equal(intent('引用 /dsh', false).action, 'ignore')
  assert.equal(intent('/dsh', false).pending, undefined)
  assert.equal(intent('/dsh 修复', false).pending, '修复')
  assert.equal(intent('继续', true).action, 'continue')
  assert.throws(() => conversation())
  assert.throws(() => db.consume(b, receipt))
  assert.throws(() => db.consume(a, '已同步'))
  db.consume(a, receipt)
  assert.throws(() => db.consume(a, receipt))
  const concurrent = new StateStore(db.base)
  assert.throws(() => concurrent.bind('a', target, 0))
  assert.equal(concurrent.find('a').bid, a.bid)
  assert.throws(() => db.bind('a', { ...target, workspace: '/not/a/real/project' }))
  assert.equal(concurrent.find('a').bid, a.bid)
  db.bind('a', undefined)
  assert.equal(db.find('a'), undefined)
  assert.equal(db.find('b').bid, b.bid)
})
test('A04 方案摘要失效、返修上限与重放', (t) => {
  const { db, a, root } = state(t)
  const plan = join(root, 'implementation_plan.md')
  assert.ok(risk('重构页面'))
  writeFileSync(plan, '1')
  const approval = db.approve(a, plan)
  writeFileSync(plan, '2')
  assert.throws(() => db.register(a, 'req', 'execute', { plan, approval }))
  const opts = { plan, approval: db.approve(a, plan), session: 's' }
  let { run } = db.register(a, 'req', 'execute', opts)
  assert.equal(db.register(a, 'req', 'execute', opts).fresh, false)
  assert.throws(() => db.bind('a', undefined))
  for (let i = 0; i < 3; i++) {
    db.update(a, run.rid, { state: 'error' })
    run = db.register(a, 'retry' + i, 'resume', { ...opts, retry: run.rid }).run
  }
  db.update(a, run.rid, { state: 'error' })
  assert.throws(() => db.register(a, 'four', 'resume', { ...opts, retry: run.rid }))
})
test('A02 同一物理目录串行、取消、超时和不同检出并行', async (t) => {
  const { db, a, b, dir, target, root } = state(t)
  symlinkSync(dir, join(root, 'link'), 'junction')
  const c = db.bind('c', { ...target, workspace: join(root, 'link'), session: 'alias' }).binding
  const add = (b) => db.register(b, 'k', 'resume', { session: b.session }).run.rid
  const r = add(a),
    s = add(b),
    u = add(c)
  assert.ok(db.acquire(a, r))
  assert.ok(!db.acquire(c, u))
  await assert.rejects(
    waitForLease(db, b, s, 100, () => 101),
    { code: 'HINT_THREAD_LOCKED' },
  )
  db.stop(b, s)
  db.update(a, r, { state: 'done' })
  await assert.rejects(waitForLease(db, b, s, 200), { exit: 130 })
  assert.ok(db.acquire(c, u))
  mkdirSync(join(root, 'independent'))
  const d = db.bind('d', { ...target, workspace: join(root, 'independent'), session: 's2' }).binding
  assert.ok(db.acquire(d, add(d)))
  assert.equal(db.stop(a, r).state, 'done')
  assert.equal(db.find('b').bid, b.bid)
})
test('A10 进程身份变化、未知投递与通知去重', (t) => {
  const { db, a, b } = state(t)
  const { run: r } = db.register(a, 'q', 'execute')
  db.acquire(a, r.rid)
  db.update(a, r.rid, { attempted: true })
  db.recover(a, Date.now() + 20000, () => 'different-start')
  assert.equal(db.run(a, r.rid).state, 'unknown')
  assert.throws(() => db.bind('a', undefined))
  assert.equal(db.register(a, 'q', 'execute').fresh, false)
  db.resolve(a, r.rid, '用户核对完成')
  assert.deepEqual(notify(db, b), {})
  assert.ok(notify(db, a).injectSteps)
  assert.deepEqual(notify(db, a), {})
  const next = db.register(a, 'r', 'execute').run
  db.update(a, next.rid, { state: 'done' })
  assert.deepEqual(notify(db, a, Date.now() + 301000), {})
})
