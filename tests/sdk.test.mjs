import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fixture, fakeModel } from './fixture.mjs'
const c = ['--conv-id', 'conv-test']
const request = (i) => [...c, '--request-id', String(i), '--prompt', '任务 ' + i]
function ok(r) {
  assert.equal(r.exit, 0, JSON.stringify(r))
  return r
}
function digest(dir) {
  const hash = createHash('sha256')
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()))
    hash.update(f.name).update(readFileSync(join(f.parentPath, f.name)))
  return hash.digest('hex')
}
test('A01 A06 A07 A08 原生执行、恢复、分叉改名和离线接管', { timeout: 70000 }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const calls = await fakeModel(t, env, (_, n) =>
    n === 1
      ? { name: 'write', input: { file_path: join(dir, 'sample.txt'), content: 'example' } }
      : '回复 ' + n,
  )
  const options = ok(await call('sync-options', dir))
  assert.ok(options.models.some((m) => m.images))
  const binding = ok(await call('bind', dir, ...c))
  ok(await call('confirm', ...c, '--receipt', binding.receipt))
  assert.equal((await call('confirm', ...c, '--receipt', binding.receipt)).exit, 2)
  assert.equal(calls.length, 0)
  const first = ok(await call('execute', dir, ...request(1), '--no-tests'))
  assert.equal(readFileSync(join(dir, 'sample.txt'), 'utf8'), 'example')
  assert.equal(ok(await call('execute', dir, ...request(1))).run_id, first.run_id)
  assert.equal(calls.length, 2)
  assert.match(JSON.stringify(calls[0].messages), /请不要过度思考\\n\\n任务 1/)
  assert.equal(calls[0].model, 'deepseek-flash')
  assert.equal(calls[0].output_config?.effort, 'max')
  const second = ok(await call('resume', dir, ...request(2)))
  assert.equal(second.session_id, first.session_id)
  assert.match(JSON.stringify(calls.at(-1).messages), /回复 2/)
  const r = await call('resume', dir, ...request(3), '--session', 'absent')
  assert.notEqual(r.exit, 0)
  const child = ok(await call('fork', dir, ...request(4)))
  assert.notEqual(child.session_id, first.session_id)
  const renamed = ok(await call('rename', ...c, '--title', '分叉标题'))
  assert.equal(renamed.status, '已同步')
  const s = ok(await call('list-sessions', '--all'))
  assert.equal(s.items.find((i) => i.id === child.session_id).title, '分叉标题')
  assert.notEqual(s.items.find((i) => i.id === first.session_id).title, '分叉标题')
  const before = digest(env.DSH_HOME)
  delete env.DEEPSEEK_API_KEY
  const offline = ok(
    await call('bind', dir, ...c, '--session', first.session_id, '--mode', 'antigravity-only'),
  )
  const shared = ok(await call('confirm', ...c, '--receipt', offline.receipt))
  assert.equal(shared.imported, 4)
  assert.equal(shared.questions.length, 2)
  assert.ok(!JSON.stringify(shared).includes('system-reminder'))
  for (const op of ['execute', 'resume', 'review', 'fork', 'sync-options'])
    assert.equal((await call(op, ...request(5))).exit, 5)
  assert.equal(digest(env.DSH_HOME), before)
  assert.equal(calls.length, 4)
  ok(await call('exit', ...c))
  assert.equal(ok(await call('status', ...c)).bound, false)
})
test('A05 真实只读工具拒绝写入', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const file = join(dir, 'denied')
  const calls = await fakeModel(t, env, (_, n) =>
    n === 1 ? { name: 'write', input: { file_path: file, content: 'no' } } : '已结束',
  )
  ok(await call('bind', dir, ...c))
  const r = await call('review', dir, ...request(1), '--adversarial')
  assert.equal(r.outcome, 'blocked', JSON.stringify(r))
  assert.ok(r.report, JSON.stringify(r))
  assert.equal(existsSync(file), false)
  assert.ok(
    !calls[0].tools.some((t) =>
      ['bash', 'pwsh', 'subagent', 'schedule', 'cordis', 'web_fetch', 'web_search'].includes(t.name),
    ),
  )
  assert.equal(calls.length, 2)
})
test('A08 无压缩、损坏和未知格式历史均不触发写入', async (t) => {
  const { dir, env, call } = fixture(t)
  const fs = await import('node:fs')
  const zlib = await import('node:zlib')
  env.AGY_DSH_LOCAL = '1'
  const calls = await fakeModel(t, env)
  ok(await call('bind', dir, ...c))
  const r = ok(await call('execute', dir, ...request(1)))
  const log = join(
    env.DSH_HOME,
    readdirSync(env.DSH_HOME, { recursive: true }).find((f) => f.endsWith('.jsonl.zstd')),
  )
  const plain = log.replace('.zstd', '')
  writeFileSync(plain, zlib.zstdDecompressSync(readFileSync(log)))
  fs.unlinkSync(log)
  const before = digest(env.DSH_HOME)
  assert.equal(ok(await call('show-session', r.session_id)).imported, 2)
  assert.equal(digest(env.DSH_HOME), before)
  for (const bytes of ['', 'invalid JSON', '{"version":999}']) {
    writeFileSync(plain, bytes)
    const before = digest(env.DSH_HOME)
    const failure = await call('show-session', r.session_id)
    assert.notEqual(failure.exit, 0)
    assert.equal(digest(env.DSH_HOME), before)
  }
  assert.equal(calls.length, 1)
})
test('A10 运行中停止不重发，写权释放后仍能原位续聊', { timeout: 30000 }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const calls = await fakeModel(t, env, (_, n) => (n === 1 ? null : '恢复成功'))
  ok(await call('bind', dir, ...c))
  const pending = call('execute', dir, ...request(1))
  let r
  for (let i = 0; i < 35; i++) {
    r = ok(await call('status', ...c)).run
    if (r?.state === 'running' && calls.length) break
    await new Promise((resolve) => setTimeout(resolve, 90))
  }
  assert.equal(r.state, 'running')
  ok(await call('stop', ...c, '--run-id', r.run_id))
  const stopped = await pending
  assert.equal(stopped.exit, 130, JSON.stringify(stopped))
  assert.equal((await call('execute', dir, ...request(1))).run_id, r.run_id)
  assert.equal(calls.length, 1)
  const result = await call('resume', dir, ...request(2))
  assert.equal(result.session_id, r.session_id, JSON.stringify(result))
  assert.equal(result.exit, 0)
})
test('A09 真实命令退出码与工具证据', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  await fakeModel(t, env, (_, n) =>
    n === 1
      ? { name: 'bash', input: { command: 'printf OK', description: 'test' } }
      : n === 3
        ? { name: 'bash', input: { command: 'exit 7', description: 'test' } }
        : '完成',
  )
  ok(await call('bind', dir, ...c))
  const first = ok(await call('execute', dir, ...request(1), '--check', 'printf OK'))
  assert.equal(JSON.parse(readFileSync(first.report)).commands[0].exit, 0)
  const second = await call('resume', dir, ...request(2))
  assert.equal(second.exit, 1, JSON.stringify(second))
  assert.equal(JSON.parse(readFileSync(second.report)).commands[0].exit, 7)
})
test('真实执行保留联网工具、实时更新进度并容忍已自愈中间命令', { skip: process.platform === 'win32', timeout: 30000 }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const calls = await fakeModel(t, env, (_, n) =>
    n === 1
      ? {
          name: 'bash',
          input: {
            command: "python3 -c \"print('X'*320)\"; echo 'real-boom-err' >&2; sleep 0.6; exit 1",
            description: 'fail then recover',
          },
        }
      : n === 2
        ? { name: 'bash', input: { command: 'printf RECOVERED', description: 'recover' } }
        : '自愈完成',
  )
  ok(await call('bind', dir, ...c))
  const pending = call('execute', dir, ...request(1))
  let observedStage = ''
  let observedTools = 0
  let observedLog = ''
  for (let i = 0; i < 60; i++) {
    const st = ok(await call('status', ...c)).run
    if (st?.progress?.tools) {
      observedStage = st.stage || ''
      observedTools = st.progress.tools
      observedLog = st.events_log || ''
      if (observedStage && observedStage !== '已送达') break
    }
    if (st && !['queued', 'starting', 'running'].includes(st.state)) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const done = ok(await pending)
  assert.equal(done.outcome, 'completed', JSON.stringify(done))
  assert.ok(calls[0].tools.some((tool) => tool.name === 'web_fetch'), 'workspace-write 应提供 web_fetch')
  assert.ok(observedTools >= 1 || (done.progress?.tools ?? 0) >= 2)
  assert.ok(observedStage !== '已送达')
  assert.ok(observedLog || existsSync(done.report.replace('report.json', 'events.jsonl')))
  const report = JSON.parse(readFileSync(done.report, 'utf8'))
  assert.equal(report.status, 'completed')
  assert.deepEqual(report.issues, [])
  assert.equal(report.recovered_issues.length, 1)
  assert.match(report.recovered_issues[0], /real-boom-err/)
  const session = ok(await call('show-session', done.session_id))
  assert.equal(session.pending, false)
  assert.ok(session.activity.tool_calls >= 2)
  assert.equal(session.activity.last_tool, 'bash')
})
