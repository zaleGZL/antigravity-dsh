import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fixture, fakeModel } from './fixture.mjs'
import { StateStore } from '../plugin/runtime/core/state.js'
import { atomic, privateDir, sleep } from '../plugin/runtime/core/common.js'
import { serveHolder, sdkHolder, forward } from '../plugin/runtime/adapters/dsh/owner.js'
import { launch } from '../plugin/runtime/adapters/dsh/launch.js'
test(
  'A06 原生持有者跨进程投递、占用回退与定向取消',
  { skip: process.platform === 'win32', timeout: 40000 },
  async (t) => {
    const { env, dir, root, call } = fixture(t)
    env.AGY_DSH_LOCAL = '1'
    const calls = await fakeModel(t, env, (_, n) => (n === 3 ? null : '消息' + n))
    const conv = ['--conv-id', 'conv-owner']
    const first = await call('bind', dir, ...conv)
    assert.equal(first.exit, 0)
    const initial = await call('execute', dir, ...conv, '--prompt', 'init', '--request-id', 'first')
    const scope = { workspace: dir, root: env.DSH_HOME, sid: initial.session_id, route: first.binding.route }
    const work = privateDir(join(root, 'owner'))
    atomic(join(work, 'control.json'), { sid: scope.sid, permission: 'workspace-write' })
    const client = launch(dir, scope.root, work, false, env)
    client.start()
    let close
    try {
      await client.initialize({ cwd: dir, ...scope.route })
      await client.resumeSession(scope.sid, { permissionMode: 'workspace-write' })
      const db = new StateStore(env.AGY_DSH_HOME)
      const run = (req, flags = []) =>
        call('resume', dir, ...conv, '--request-id', req, '--prompt', '续聊', ...flags)
      const locked = await run('locked', ['--no-queue-on-lock'])
      assert.equal(locked.exit, 4, JSON.stringify(locked))
      assert.equal(calls.length, 1)
      const h = sdkHolder(client, scope, true)
      close = await serveHolder(db, h)
      const sent = await run('sent', ['--owner'])
      assert.equal(sent.exit, 0, JSON.stringify(sent))
      assert.equal(sent.session_id, initial.session_id)
      assert.equal(calls.length, 2)
      assert.equal((await run('sent', ['--owner'])).run_id, sent.run_id)
      const waiting = run('stop', ['--owner'])
      for (let i = 0; i < 100 && calls.length < 3; i++) await sleep(50)
      assert.equal(calls.length, 3)
      const { run: r } = await call('status', ...conv)
      assert.equal(r.state, 'running')
      await call('stop', ...conv, '--run-id', r.run_id)
      const result = await waiting
      assert.equal(result.exit, 130, JSON.stringify(result))
      assert.equal(calls.length, 3)
    } finally {
      close?.()
      await client.close()
    }
  },
)
test('未验证路由、附件和绑定版本时不向持有者发送', { skip: process.platform === 'win32' }, async (t) => {
  const { env, dir } = fixture(t)
  const db = new StateStore(env.AGY_DSH_HOME)
  const route = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const scope = { workspace: dir, root: env.DSH_HOME, sid: 'session-123', route }
  const b = db.bind('a', { ...scope, session: scope.sid, mode: 'delegate' }).binding
  const { run } = db.register(b, 'r', 'resume', { session: b.session })
  db.acquire(b, run.rid)
  let count = 0
  const close = await serveHolder(db, {
    ...scope,
    images: false,
    ready: async () => true,
    enqueue: async () => {
      count++
      throw Error('unexpected')
    },
  })
  try {
    for (const [binding, model, blocks] of [
      [b, { ...route, model: 'unsupported' }, []],
      [b, route, [{ type: 'image' }]],
      [{ ...b, revision: 0 }, route, []],
    ]) {
      assert.equal(await forward(db, binding, run.rid, model, blocks, () => {}, false), undefined)
    }
    assert.equal(count, 0)
    assert.equal(db.run(b, run.rid).attempted, false)
  } finally {
    close()
  }
})
