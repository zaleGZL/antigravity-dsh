import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { stringify } from 'yaml'
import { fixture, fakeModel } from './fixture.mjs'
import { api, grant } from '../plugin/runtime/console/api.js'
import { conversation, StateStore } from '../plugin/runtime/core/state.js'
import { observe } from '../plugin/runtime/adapters/dsh/history.js'
import { modelSettings, localOptions } from '../plugin/runtime/adapters/dsh/models.js'
import { acceptsImages, choose, GLOBAL_PROMPT_PREFIX } from '../plugin/runtime/adapters/dsh/input.js'
import { args } from '../plugin/runtime/cli/args.js'

const gateway = {
  api: 'openai-completions',
  apiKeyEnv: 'TEAM_API_KEY',
  baseURL: 'https://example.invalid/v1',
  models: [
    { id: 'one', input: ['text', 'image'] },
    { id: 'two', reasoningEfforts: { high: 'high' } },
  ],
}

function configure(root, providers, provider = 'team', model = 'two') {
  const dir = join(root, 'profiles/desktop')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'cordis.patch.yml')
  writeFileSync(
    path,
    stringify([
      { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } },
      { id: 'agent-default-model', config: { provider, model } },
      { id: 'desktop-only', name: 'unrelated-plugin', config: { unrelated: 'ignore' } },
    ]),
  )
  return path
}

test('DSH 自定义模型按服务商区分能力和默认项，面板提交完整路由', async (t) => {
  const { env, dir, call } = fixture(t)
  const root = env.DSH_HOME
  configure(root, {
    team: gateway,
    openai: { baseURL: 'https://example.invalid/v1', apiKeyEnv: 'OTHER_API_KEY', models: [{ id: 'one' }] },
  })
  const { models, defaultRoute } = await localOptions(root)
  assert.deepEqual(defaultRoute, { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'max' })
  assert.deepEqual(choose(args([]), undefined, models, defaultRoute), defaultRoute)
  assert.equal(acceptsImages(models, { provider: 'openai', model: 'one' }), false)
  assert.equal(acceptsImages(models, { provider: 'team', model: 'one' }), true)
  assert.throws(() => choose(args(['bind', '--model', 'one']), undefined, models), {
    code: 'AMBIGUOUS_MODEL',
  })
  assert.throws(() => choose(args(['bind', '--model', 'two', '--effort', 'max']), undefined, models))
  const custom = choose(args(['bind', '--model', 'two', '--effort', 'high']), undefined, models)
  assert.deepEqual(custom, { provider: 'team', model: 'two', effort: 'high' })
  assert.equal(
    choose(args(['bind', '--model', 'one', '--provider', 'openai']), custom, models).effort,
    undefined,
  )
  const db = new StateStore(env.AGY_DSH_HOME)
  t.after(() => db.db.close())
  const conv = 'conv-provider'
  const { ticket } = grant(db, conversation(conv), dir, root)
  const q = { conv, ticket, rev: '0' }
  const opts = await api(db, 'options', q)
  assert.deepEqual(opts.defaultRoute, defaultRoute)
  assert.deepEqual(opts.models, models)
  assert.doesNotMatch(JSON.stringify(opts), /example.invalid|API_KEY|unrelated-plugin/)
  const bind = await api(db, 'bind', { ...q, provider: 'openai', model: 'one' })
  assert.equal(bind.binding.route.provider, 'openai')
  assert.equal(bind.binding.route.model, 'one')
  assert.equal(bind.binding.explicitRoute, true)
  const listed = await call('select', dir, '--conv-id', conv)
  assert.deepEqual(listed.models, models)
  assert.deepEqual(listed.defaultRoute, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    effort: 'max',
  })
  assert.equal((await call('quota', '--conv-id', conv, '--balance')).available, false)
  configure(root, { team: gateway })
  const stale = await call('execute', dir, '--conv-id', conv, '--prompt', 'test', '--request-id', 'r')
  assert.equal(stale.code, 'UNSUPPORTED_ROUTE')
})

test('模型配置拒绝明文凭据、官方密钥复用、非本地 HTTP 和无效 YAML', async (t) => {
  const { env, call } = fixture(t)
  const root = env.DSH_HOME
  for (const unsafe of [
    { headers: { Authorization: 'sensitive-value' } },
    { apiKey: 'sensitive-value' },
    { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    { baseURL: 'https://user:sensitive-value@example.invalid/v1' },
    { baseURL: 'https://example.invalid/v1?key=sensitive-value' },
    { baseURL: 'http://example.invalid/v1' },
  ]) {
    configure(root, { team: { ...gateway, ...unsafe } })
    assert.throws(
      () => modelSettings(root),
      (e) => !e.message.includes('sensitive-value'),
    )
  }
  const path = configure(root, { team: gateway })
  writeFileSync(path, 'oops: [sensitive-value')
  const error = await call('list-options')
  assert.equal(error.code, 'INVALID_MODEL_CONFIG')
  assert.doesNotMatch(JSON.stringify(error), /sensitive-value/)
  const offline = await call('select', root)
  assert.deepEqual(offline.models, [])
  assert.ok(offline.modes.includes('antigravity-only'))
  assert.equal((await call('bind', root, '--conv-id', 'conv-offline', '--mode', 'antigravity-only')).exit, 0)
})

test('自定义网关通过 DSH 托管凭据执行与续聊，实际路由和密钥不串用', { timeout: 40000 }, async (t) => {
  const { dir, env, call } = fixture(t)
  const calls = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const parsed = JSON.parse(raw)
    const { model } = parsed
    calls.push({ url: req.url, auth: req.headers.authorization, model, messages: parsed.messages })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: 'ok-' + model }, null],
      [{}, 'stop'],
    ]) {
      const chunk = {
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason }],
      }
      res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const root = env.DSH_HOME
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
  configure(root, { team: { ...gateway, baseURL } })
  writeFileSync(
    join(root, '.credentials.yaml'),
    stringify({ version: 1, refs: { TEAM_API_KEY: 'managed-test-key' } }),
    { mode: 0o600 },
  )
  const conv = ['--conv-id', 'conv-native']
  const synced = await call('sync-options', dir)
  assert.equal(synced.exit, 0, JSON.stringify(synced))
  assert.deepEqual(
    synced.models.filter((m) => m.provider === 'team').map((m) => m.model),
    ['one', 'two'],
  )
  assert.equal(calls.length, 0)
  const binding = await call('bind', dir, ...conv, '--provider', 'team', '--model', 'two')
  assert.deepEqual(binding.binding.route, { provider: 'team', model: 'two' })
  const first = await call('execute', dir, ...conv, '--prompt', 'first', '--request-id', 'one')
  assert.equal(first.exit, 0, JSON.stringify(first))
  assert.equal(first.summary, 'ok-two')
  const next = await call(
    'resume',
    dir,
    ...conv,
    '--provider',
    'team',
    '--model',
    'one',
    '--prompt',
    'second',
    '--request-id',
    'two',
  )
  assert.equal(next.exit, 0, JSON.stringify(next))
  assert.equal(next.session_id, first.session_id)
  assert.equal(next.summary, 'ok-one')
  assert.equal((await observe(root, next.session_id)).route.model, 'one')
  assert.deepEqual(
    calls.map(({ url, auth, model }) => ({ url, auth, model })),
    ['two', 'one'].map((model) => ({ model, url: '/v1/chat/completions', auth: 'Bearer managed-test-key' })),
  )
  const firstUserText = JSON.stringify(calls[0].messages.find((m) => m.role === 'user')?.content ?? '')
  assert.ok(firstUserText.includes(GLOBAL_PROMPT_PREFIX + '\\n\\nfirst'), firstUserText)
  for (const r of [first, next]) {
    const run = join(env.AGY_DSH_HOME, 'runs', r.run_id)
    for (const name of readdirSync(run))
      assert.doesNotMatch(
        readFileSync(join(run, name), 'utf8'),
        /managed-test-key|dummy-local|unrelated-plugin/,
      )
  }
  const failed = await call(
    'execute',
    dir,
    '--one-shot',
    '--provider',
    'team',
    '--model',
    'two',
    '--effort',
    'max',
    '--prompt',
    'bad',
    '--request-id',
    'three',
  )
  assert.notEqual(failed.exit, 0)
  writeFileSync(join(root, '.credentials.yaml'), 'version: 1\nrefs: {}\n')
  const missing = await call(
    'execute',
    dir,
    '--one-shot',
    '--provider',
    'team',
    '--model',
    'two',
    '--prompt',
    'no key',
    '--request-id',
    'four',
  )
  assert.equal(missing.code, 'UNSUPPORTED_ROUTE')
  assert.equal(missing.delivery, '未投递')
  assert.equal(calls.length, 2)
})

test('未指定模型时默认优先 openai/ds-flash-max，不可用时回退 deepseek-flash (max)，且顶部注入全局提示词', { timeout: 50000 }, async (t) => {
  const { dir, env, call } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const officialCalls = await fakeModel(t, env, (_, n) => 'official-' + n)
  let openaiStatus = 200
  const openaiCalls = []
  const openaiServer = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const parsed = JSON.parse(raw)
    openaiCalls.push({ auth: req.headers.authorization, model: parsed.model, messages: parsed.messages })
    if (openaiStatus !== 200) {
      res.writeHead(openaiStatus, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: 'openai-ok-' + parsed.model }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'chatcmpl-openai',
            object: 'chat.completion.chunk',
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise((resolve) => openaiServer.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    openaiServer.closeAllConnections()
    openaiServer.close()
  })

  const root = env.DSH_HOME
  const openaiProfile = {
    api: 'openai-completions',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'http://127.0.0.1:' + openaiServer.address().port + '/v1',
    models: [{ id: 'ds-flash-max', input: ['text', 'image'] }],
  }
  configure(root, { openai: openaiProfile }, 'openai', 'ds-flash-max')

  // 1. 有配置但无凭据时，默认直接回退 deepseek-official / deepseek-flash (max)
  const optsNoKey = await call('list-options')
  assert.deepEqual(optsNoKey.defaultRoute, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    effort: 'max',
  })
  const noKeyRun = await call('execute', dir, '--one-shot', '--prompt', '检查无密钥回退', '--request-id', 'fb-nokey')
  assert.equal(noKeyRun.exit, 0, JSON.stringify(noKeyRun))
  assert.equal(noKeyRun.summary, 'official-1')
  assert.equal(openaiCalls.length, 0)
  assert.equal(officialCalls.length, 1)
  assert.equal(officialCalls[0].model, 'deepseek-flash')
  assert.equal(officialCalls[0].output_config?.effort, 'max')
  const noKeyUserText = JSON.stringify(officialCalls[0].messages.find((m) => m.role === 'user')?.content ?? '')
  assert.ok(noKeyUserText.includes(GLOBAL_PROMPT_PREFIX + '\\n\\n检查无密钥回退'), noKeyUserText)

  // 2. 配置好 OPENAI_API_KEY 后，未指定模型默认使用 openai / ds-flash-max
  writeFileSync(
    join(root, '.credentials.yaml'),
    stringify({ version: 1, refs: { OPENAI_API_KEY: 'openai-test-key' } }),
    { mode: 0o600 },
  )
  const optsWithKey = await call('list-options')
  assert.deepEqual(optsWithKey.defaultRoute, { provider: 'openai', model: 'ds-flash-max' })
  const db = new StateStore(env.AGY_DSH_HOME)
  t.after(() => db.db.close())
  const conv = 'conv-auto-default'
  const { ticket } = grant(db, conversation(conv), dir, root)
  const bound = await api(db, 'bind', { conv, ticket, rev: '0', mode: 'delegate', autoRoute: '1' })
  assert.deepEqual(bound.binding.route, { provider: 'openai', model: 'ds-flash-max' })
  assert.equal(bound.binding.explicitRoute, false)

  const okRun = await call('execute', dir, '--conv-id', conv, '--prompt', '走默认路由', '--request-id', 'auto-1')
  assert.equal(okRun.exit, 0, JSON.stringify(okRun))
  assert.equal(okRun.summary, 'openai-ok-ds-flash-max')
  assert.equal(openaiCalls.length, 1)
  assert.equal(openaiCalls[0].model, 'ds-flash-max')
  assert.equal(openaiCalls[0].auth, 'Bearer openai-test-key')
  const okUserText = JSON.stringify(openaiCalls[0].messages.find((m) => m.role === 'user')?.content ?? '')
  assert.ok(okUserText.includes(GLOBAL_PROMPT_PREFIX + '\\n\\n走默认路由'), okUserText)

  // 3. 运行时 openai/ds-flash-max 网关返回 401 不可用：resume 未显式指定模型时自动回退至 deepseek-flash (max)
  openaiStatus = 401
  const resumeFallback = await call('resume', dir, '--conv-id', conv, '--prompt', '续聊回退', '--request-id', 'auto-2')
  assert.equal(resumeFallback.exit, 0, JSON.stringify(resumeFallback))
  assert.equal(resumeFallback.session_id, okRun.session_id)
  assert.equal(resumeFallback.summary, 'official-2')
  const resumeReport = JSON.parse(readFileSync(resumeFallback.report, 'utf8'))
  assert.deepEqual(resumeReport.route, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    effort: 'max',
  })
  assert.deepEqual(resumeReport.fallback_from, { provider: 'openai', model: 'ds-flash-max' })
  assert.equal(officialCalls.at(-1).model, 'deepseek-flash')
  assert.equal(officialCalls.at(-1).output_config?.effort, 'max')

  // 4. 新建 execute 未指定模型且 openai 网关 401 不可用：自动回退并绑定到干净的新会话
  const convNew = 'conv-exec-fallback'
  await call('bind', dir, '--conv-id', convNew)
  const execFallback = await call('execute', dir, '--conv-id', convNew, '--prompt', '新建回退', '--request-id', 'auto-3')
  assert.equal(execFallback.exit, 0, JSON.stringify(execFallback))
  assert.equal(execFallback.summary, 'official-3')
  const execReport = JSON.parse(readFileSync(execFallback.report, 'utf8'))
  assert.deepEqual(execReport.route, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    effort: 'max',
  })
  assert.deepEqual(execReport.fallback_from, { provider: 'openai', model: 'ds-flash-max' })

  // 5. 用户显式指定 --provider openai --model ds-flash-max 遇到 401 时不自动切换官方模型
  const officialBeforeExplicit = officialCalls.length
  const explicitFail = await call(
    'execute',
    dir,
    '--one-shot',
    '--provider',
    'openai',
    '--model',
    'ds-flash-max',
    '--prompt',
    '显式不回退',
    '--request-id',
    'explicit-1',
  )
  assert.notEqual(explicitFail.exit, 0)
  assert.equal(officialCalls.length, officialBeforeExplicit)
})
