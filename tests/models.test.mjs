import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { stringify } from 'yaml'
import { fixture } from './fixture.mjs'
import { api, grant } from '../plugin/runtime/console/api.js'
import { conversation, StateStore } from '../plugin/runtime/core/state.js'
import { observe } from '../plugin/runtime/adapters/dsh/history.js'
import { modelSettings, localOptions } from '../plugin/runtime/adapters/dsh/models.js'
import { acceptsImages, choose } from '../plugin/runtime/adapters/dsh/input.js'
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
  assert.equal(choose(args([]), undefined, models, defaultRoute).model, 'two')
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
  const listed = await call('select', dir, '--conv-id', conv)
  assert.deepEqual(listed.models, models)
  assert.deepEqual(listed.defaultRoute, { provider: 'team', model: 'two' })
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
    const { model } = JSON.parse(raw)
    calls.push({ url: req.url, auth: req.headers.authorization, model })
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
  const binding = await call('bind', dir, ...conv)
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
    calls,
    ['two', 'one'].map((model) => ({ model, url: '/v1/chat/completions', auth: 'Bearer managed-test-key' })),
  )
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
  const missing = await call('execute', dir, '--one-shot', '--prompt', 'no key', '--request-id', 'four')
  assert.equal(missing.code, 'UNSUPPORTED_ROUTE')
  assert.equal(missing.delivery, '未投递')
  assert.equal(calls.length, 2)
})
