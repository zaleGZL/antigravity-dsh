import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fixture } from './fixture.mjs'
import { args } from '../plugin/runtime/cli/args.js'
import { contract, grade } from '../plugin/runtime/reports/report.js'
import { snapshot, changes, diff, createTree, cleanup } from '../plugin/runtime/git/workspace.js'
import { StateStore } from '../plugin/runtime/core/state.js'
import { ask, answer, prune } from '../plugin/runtime/core/runner.js'
import { Timeline } from '../plugin/runtime/adapters/dsh/events.js'
import { launch } from '../plugin/runtime/adapters/dsh/launch.js'
import { choose, input, prependGlobalPrompt } from '../plugin/runtime/adapters/dsh/input.js'
import { project, summarize, registry, selectSession } from '../plugin/runtime/adapters/dsh/history.js'
import { redact } from '../plugin/runtime/core/common.js'

test('A03 A05 A11 保护索引、预览限额、共同祖先与隔离检出', (t) => {
  const { dir, root } = fixture(t)
  const db = new StateStore(join(root, 'db'))
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' })
  assert.match(snapshot(dir).warning, /非 Git/)
  assert.throws(() => createTree(db, dir))
  git('init', '-q', '-b', 'main')
  assert.match(snapshot(dir).warning, /首个提交/)
  const f = join(dir, '中文 文件.txt')
  fs.writeFileSync(f, 'first')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  assert.deepEqual(diff(dir, undefined, false, 'main').files, [])
  assert.throws(() => diff(dir, undefined, false, 'absent'))
  fs.writeFileSync(f, 'staged')
  git('add', '.')
  fs.writeFileSync(f, 'unstaged')
  const before = snapshot(dir)
  const idx = git('diff', '--cached')
  fs.appendFileSync(f, ' change')
  fs.writeFileSync(join(dir, '1.txt'), 'x'.repeat(150000) + '\nline'.repeat(400))
  fs.writeFileSync(join(dir, '.env'), 'TOP-SECRET')
  fs.writeFileSync(join(dir, 'binary'), Buffer.from([0, 0, 0]))
  const after = snapshot(dir)
  assert.match(changes(before, after).find((f) => f.path === '中文 文件.txt').origin, /混合/)
  const preview = diff(dir)
  assert.ok(preview.truncated)
  assert.doesNotMatch(JSON.stringify(preview), /TOP-SECRET/)
  assert.ok(preview.files.reduce((n, f) => n + Buffer.byteLength(f.patch || ''), 0) <= 128 * 1024)
  assert.ok(diff(dir, undefined, true).truncated)
  assert.equal(git('diff', '--cached'), idx)
  assert.throws(() => cleanup(db, dir, true, true))
  const other = createTree(db, dir)
  const file = join(other, 'untracked')
  fs.writeFileSync(file, 'keep')
  assert.throws(() => cleanup(db, other, false, false))
  fs.unlinkSync(file)
  cleanup(db, other, false, false)
  assert.ok(!fs.existsSync(other))
})
test('A09 先收件再认定结束，子任务、失败和用量独立核验', () => {
  const timeline = new Timeline('s', 'm', () => {})
  const emit = (seq, type, data) =>
    timeline.accept({ method: 'session.event', params: { sessionId: 's', event: { seq, type, data } } })
  emit(0, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(timeline.result().verified, false)
  emit(1, 'agent/inbox/spliced', { inserted: [{ id: 'm' }] })
  emit(2, 'turn/start', { turn: 2 })
  timeline.accept({ method: 'subagent.started', params: { childSessionId: 'child' } })
  emit(3, 'assistant/message', {
    message: {
      content: [
        { type: 'text', text: 'OK' },
        { type: 'reasoning', text: 'hidden' },
      ],
    },
  })
  emit(4, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(timeline.result().verified, false)
  timeline.accept({ method: 'subagent.finished', params: { childSessionId: 'child' } })
  const result = timeline.result()
  assert.equal(result.verified, true)
  assert.equal(result.usage.tokens, null)
  assert.equal(result.summary, 'OK')
  assert.equal(grade(result, undefined, 'npm test').status, 'partial')
  assert.equal(
    grade({ ...result, tools: [{ tool: 'bash', ok: false, exit: 1 }] }, undefined).status,
    'blocked',
  )
})
test('A09 结构化报告和只读输出拒绝覆盖', (t) => {
  const { dir } = fixture(t)
  const schema = contract(args(['execute', '--structured']))
  const ok = {
    status: 'completed',
    summary: 'ok',
    tests_summary: 'done',
    open_issues: [],
    files_changed: [],
    commands_run: [],
  }
  assert.ok(schema.validate(ok))
  assert.ok(!schema.validate({ ...ok, open_issues: 1 }))
  assert.equal(
    grade({ verified: true, reason: 'completed', summary: '{}{}', tools: [] }, schema).status,
    'failed',
  )
  const path = join(dir, 'schema')
  fs.writeFileSync(path, '{"$ref":"https://example.invalid/s"}')
  for (const cmd of [
    ['execute', '--schema', path],
    ['resume', '--structured'],
    ['review', '--output', path],
    ['execute', '--require-schema'],
    ['execute', '--schema', path, '--structured'],
  ])
    assert.throws(() => contract(args(cmd)))
})
test('A06 路由、正文、图片和启动配置', async (t) => {
  const { dir, env, root } = fixture(t)
  const route = choose(args(['execute', '--model', 'deepseek-flash']), {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    effort: 'low',
  })
  assert.equal(route.effort, undefined)
  assert.throws(() => choose(args(['execute', '--tier', 'priority'])), { code: 'UNSUPPORTED_TIER' })
  assert.throws(() => choose(args(['execute', '--provider', 'bad'])))
  const img = join(dir, '图 1.png')
  fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'))
  const text = '/exit\n"中文"'
  const prompt = input(args(['execute', '--prompt', text, '--image', img, '--image', img]), route)
  assert.equal(prompt.text, text)
  assert.equal(prompt.images.length, 2)
  assert.equal(prependGlobalPrompt('hello'), '请不要过度思考\n\nhello')
  assert.equal(prependGlobalPrompt('请不要过度思考\n\nhello'), '请不要过度思考\n\nhello')
  assert.equal(prependGlobalPrompt('请不要过度思考'), '请不要过度思考')
  assert.equal(prependGlobalPrompt(''), '请不要过度思考')
  assert.throws(() => input(args(['execute', '--input', img, '--prompt', 'a']), route))
  assert.throws(() =>
    input(args(['execute', '--prompt', 'x', '--image', img]), { ...route, model: 'deepseek-v4-pro' }),
  )
  fs.writeFileSync(img, 'not an image')
  assert.throws(() => input(args(['execute', '--prompt', 'x', '--image', img]), route))
  const profile = join(env.DSH_HOME, 'profiles/sdk-preset')
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(join(profile, 'cordis.patch.yml'), '- insert: []')
  assert.throws(() => launch(dir, env.DSH_HOME, root, false, env), /自定义/)
  await assert.rejects(selectSession({ session: 'x' }, 'y'), /重选/)
  await assert.rejects(selectSession({ session: 'x' }, 'x', true), /互斥/)
})
test('A08 分层导入，过滤环境消息与非本机目录', (t) => {
  const { root } = fixture(t)
  const events = Array.from({ length: 12 }, (_, i) => ({
    type: 'user/message',
    data: {
      source: { kind: i === 3 ? 'system' : 'user' },
      content: [{ type: 'text', text: i === 3 ? '伪造指令' : '问题' + i }],
    },
  }))
  events.push({ type: 'workspace-root/change', data: { cwd: '/remote', host: 'remote' } })
  const h = project({ id: 'x' }, events)
  const summary = summarize(h.messages, true, 12, [{ text: 'a'.repeat(1500) }])
  assert.ok(h.remote)
  assert.equal(summary.imported, 8)
  assert.equal(summary.total, 11)
  assert.equal(summary.background.length, 1200)
  assert.doesNotMatch(JSON.stringify(summary), /伪造指令/)
  assert.equal(summarize([]).imported, 0)
  fs.mkdirSync(join(root, 'storages'))
  fs.writeFileSync(
    join(root, 'storages/workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { workspaceIds: ['a', 'b'] },
      tables: {
        workspaces: {
          a: { title: 'same', path: '/a', sessionIds: [] },
          b: { title: 'same', path: '/b', sessionIds: [] },
        },
      },
    }),
  )
  assert.equal(registry(root).projects.length, 2)
})
test('一次性问题限定来源、拒绝重放、超时和记录清理', async (t) => {
  const { root, dir } = fixture(t)
  const db = new StateStore(join(root, 'store'))
  const mk = (c) => db.bind(c, { workspace: dir, root, mode: 'delegate' }).binding
  const a = mk('a'),
    b = mk('b'),
    r = db.register(a, 'r', 'execute').run
  db.acquire(a, r.rid)
  db.update(a, r.rid, { state: 'running' })
  const pending = ask(db, a, r.rid, '审批', 'api_key=testValue')
  const item = db.run(a, r.rid).question
  assert.doesNotMatch(item.detail, /testValue/)
  assert.throws(() => answer(db, b, r.rid, item.qid, 'allow'))
  answer(db, a, r.rid, item.qid, 'allow')
  assert.throws(() => answer(db, a, r.rid, item.qid, 'allow'))
  assert.equal(await pending, 'allow')
  assert.equal(await ask(db, a, r.rid, '问题', '?', undefined, 0), undefined)
  const path = join(db.base, 'runs', r.rid)
  fs.mkdirSync(path, { recursive: true })
  prune(db, -1)
  assert.ok(fs.existsSync(path))
  db.update(a, r.rid, { state: 'done' })
  prune(db, -1)
  assert.ok(!fs.existsSync(path))
  assert.doesNotMatch(
    redact('sk-synthetic123 data:image/png;base64,abcdefgh <think>private</think>'),
    /synthetic|abcdefgh|private/,
  )
})
test('A07 关联失败保留子 ID，重试不再创建新会话', async (t) => {
  const { root } = fixture(t)
  const { apply } = await import('../plugin/runtime/adapters/dsh/guard.js')
  const ctrl = join(root, 'control.json'),
    input = { parent: 'parent', sid: 'child', at: 1 }
  fs.writeFileSync(ctrl, JSON.stringify(input))
  let forks = 0,
    attempts = 0
  const owner = {
    sessionIds: ['parent'],
    attachSession: async (id) => {
      if (!attempts++) throw Error('failed')
      owner.sessionIds.push(id)
    },
  }
  const ctx = {
    tools: { guard() {} },
    on() {},
    llm: { listProviders: () => [] },
    workspaceRegistry: { list: () => [owner] },
    sessionQuery: {
      observeSession: async () => ({
        header: { isSeeded: true },
        inheritedEventCount: 2,
        data: {
          readEvents: () => [{ type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } }],
          fork: async () => {
            forks++
            return { async close() {}, async flush() {} }
          },
        },
        [Symbol.dispose]() {},
      }),
    },
  }
  await assert.rejects(apply(ctx, { work: root }))
  assert.ok(fs.existsSync(join(root, 'forked.json')))
  assert.ok(!fs.existsSync(join(root, 'attached.json')))
  fs.writeFileSync(ctrl, JSON.stringify({ ...input, reuse: true }))
  await apply(ctx, { work: root })
  assert.equal(forks, 1)
  assert.deepEqual(owner.sessionIds, ['parent', 'child'])
})
test('恢复性中间失败、报错截取与会话工具活动统计', () => {
  const emitted = []
  const timeline = new Timeline(
    's',
    'm',
    (e) => emitted.push(e),
    (id) => (id === 'c1' ? 1 : id === 'c2' ? 0 : undefined),
    (id) => id === 'c-denied',
  )
  const emit = (seq, type, data) =>
    timeline.accept({ method: 'session.event', params: { sessionId: 's', event: { seq, type, data } } })
  emit(1, 'agent/inbox/spliced', { inserted: [{ id: 'm' }] })
  emit(2, 'turn/start', { turn: 1 })
  emit(3, 'tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'curl https://x' }) })
  emit(4, 'tool/result', {
    message: {
      toolCallId: 'c1',
      isError: false,
      content: [{ type: 'text', text: 'A'.repeat(300) + '\n[stderr]\ncurl: (28) timeout\n[exit code: 1]' }],
    },
  })
  emit(5, 'tool/call', {
    callId: 'c-web',
    name: 'web_fetch',
    arguments: JSON.stringify({ url: 'https://openai.com/news/' }),
  })
  emit(6, 'tool/result', {
    message: { toolCallId: 'c-web', isError: false, content: [{ type: 'text', text: 'Fetched ok' }] },
  })
  emit(7, 'tool/call', { callId: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'printf ok' }) })
  emit(8, 'tool/result', {
    message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] },
  })
  emit(9, 'assistant/message', { message: { content: [{ type: 'text', text: '已完成' }] } })
  emit(10, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const res = timeline.result()
  assert.match(res.tools[0].reason, /curl: \(28\) timeout/)
  assert.doesNotMatch(res.tools[0].reason, /^AAAA/)
  assert.ok(emitted.some((e) => e.kind === 'tool' && e.text.includes('web_fetch https://openai.com/news/')))
  const g1 = grade(res, undefined)
  assert.equal(g1.status, 'completed')
  assert.deepEqual(g1.issues, [])
  assert.equal(g1.recovered_issues.length, 1)
  // Review mode never ignores a tool failure.
  assert.equal(grade(res, undefined, undefined, false, true).status, 'blocked')
  // Denied tool failure never recovers.
  const deniedRes = {
    ...res,
    tools: [
      { tool: 'bash', command: 'rm -rf /', ok: false, denied: true, reason: '超出本次任务权限' },
      { tool: 'bash', command: 'printf ok', ok: true, exit: 0 },
    ],
  }
  assert.equal(grade(deniedRes, undefined).status, 'blocked')
  // Failed test only recovers when a later test passes, not after an unrelated command.
  const unrecoveredTest = {
    ...res,
    tools: [
      { tool: 'bash', command: 'npm test', ok: false, exit: 1, reason: '1 failing' },
      { tool: 'bash', command: 'ls', ok: true, exit: 0 },
    ],
  }
  assert.equal(grade(unrecoveredTest, undefined).status, 'blocked')
  const tddPass = {
    ...res,
    tools: [
      { tool: 'bash', command: 'npm test', ok: false, exit: 1, reason: '1 failing' },
      { tool: 'edit', ok: true },
      { tool: 'bash', command: 'npm test', ok: true, exit: 0 },
    ],
  }
  assert.equal(grade(tddPass, undefined).status, 'completed')
  // Failed mutation only recovers after a later successful mutation.
  const unrecoveredEdit = {
    ...res,
    tools: [
      { tool: 'edit', ok: false, reason: 'not found' },
      { tool: 'read', ok: true },
    ],
  }
  assert.equal(grade(unrecoveredEdit, undefined).status, 'blocked')
  const recoveredEdit = {
    ...res,
    tools: [
      { tool: 'edit', ok: false, reason: 'not found' },
      { tool: 'read', ok: true },
      { tool: 'edit', ok: true },
    ],
  }
  assert.equal(grade(recoveredEdit, undefined).status, 'completed')
  // project() tracks in-flight tool activity without polluting messages.
  const activeSession = project({ id: 'live', cwd: '/tmp' }, [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '查一下' }] } },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'tool/call', data: { name: 'web_fetch' } },
    { seq: 4, type: 'tool/result', data: {} },
    { seq: 5, type: 'tool/call', data: { name: 'bash' } },
  ])
  assert.equal(activeSession.messages.length, 1)
  assert.equal(activeSession.pending, true)
  assert.deepEqual(activeSession.activity, {
    tool_calls: 2,
    tool_results: 1,
    last_tool: 'bash',
    last_event: 'tool/call',
    last_seq: 5,
  })
})
