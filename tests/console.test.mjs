import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fixture } from './fixture.mjs'
import { grant, api } from '../plugin/runtime/console/api.js'
import { balance } from '../plugin/runtime/console/balance.js'
import { render, page } from '../plugin/runtime/console/render.js'
import { StateStore, conversation } from '../plugin/runtime/core/state.js'
test('A02 模拟宿主应用、重发、越权、过期及完成提示', async (t) => {
  const { root, env, dir, call } = fixture(t)
  const db = new StateStore(env.AGY_DSH_HOME)
  const c = 'conv-first',
    cid = conversation(c)
  const { ticket } = grant(db, cid, dir, root)
  const params = { conv: c, ticket, rev: '0' }
  assert.equal((await api(db, 'status', params)).binding, null)
  await assert.rejects(api(db, 'options', { ...params, conv: 'conv-second' }))
  await assert.rejects(api(db, 'bind', { ...params, workspace: root }))
  const r = await api(db, 'bind', params)
  assert.equal(r.binding.workspace, dir)
  await assert.rejects(api(db, 'bind', params))
  const p = { ...params, bid: r.binding.bid, rev: String(r.binding.revision) }
  const run = db.register(r.binding, 'r', 'execute').run
  await assert.rejects(api(db, 'stop', { ...p, rid: 'fake' }))
  await assert.rejects(api(db, 'exit', p))
  await assert.rejects(api(db, 'stop', { ...p, conv: 'conv-wrong', rid: run.rid }))
  assert.equal((await api(db, 'status', p)).run.state, 'queued')
  const hook = (text) =>
    JSON.parse(
      spawnSync(process.execPath, ['plugin/skills/dsh/scripts/hook.mjs'], {
        env,
        input: JSON.stringify({ conversationId: 'first', userInput: text }),
        encoding: 'utf8',
      }).stdout,
    )
  await api(db, 'stop', { ...p, rid: run.rid })
  assert.deepEqual(hook('/dsh'), {})
  assert.ok(hook('下一步').injectSteps)
  assert.deepEqual(hook('再来'), {})
  await api(db, 'exit', p)
  await assert.rejects(api(db, 'status', p))
  const selection = await call('select', dir, '--conv-id', c)
  assert.ok(selection.url.includes('sidecar://dsh-collaborator/dsh-console/'))
  assert.ok(selection.choices.length)
  const html = readFileSync('plugin/sidecars/dsh-console/index.html', 'utf8')
  assert.ok(html.includes('host.agent.sendMessage'))
  const js = html.split('<script type="module">')[1].split('</script>')[0]
  assert.equal(spawnSync(process.execPath, ['--check', '--input-type=module'], { input: js }).status, 0)
})
test('长历史分页及安全渲染', () => {
  const list = Array.from({ length: 802 }, (_, i) => i)
  const latest = page(list),
    previous = page(list, latest.start)
  assert.equal(latest.items.length, 400)
  assert.equal(latest.items[0], 402)
  assert.equal(previous.items.at(-1), 401)
  assert.deepEqual(page(list, undefined, 800).items, [800, 801])
  const result = render(
    '**说明** $x^2$\n\n|A|B|\n|---|---|\n|1|2|\n\n<script>alert(1)</script>\n\n![图](https://example.invalid) [链接](javascript:void) <img src=x onerror=bad> sk-fakeSecret',
  )
  assert.match(result, /<math>/)
  assert.match(result, /<table>/)
  assert.doesNotMatch(result, /script|<img|onerror|javascript|https:|fakeSecret/i)
})
test('官方余额受主动授权约束，缓存不跨账号', async (t) => {
  const { root, env } = fixture(t)
  let count = 0
  const b = { root, mode: 'delegate', route: { provider: 'deepseek-official' } }
  const request = async (url, options) => {
    count++
    assert.equal(url, 'https://api.deepseek.com/user/balance')
    assert.equal(options.redirect, 'error')
    return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '5.10' }] })
  }
  assert.equal((await balance(b, root, false, env, request)).available, false)
  await balance(b, root, true, { ...env, DEEPSEEK_BASE_URL: 'https://custom.invalid' }, request)
  await balance({ ...b, mode: 'antigravity-only' }, root, true, env, request)
  assert.equal(count, 0)
  assert.ok((await balance(b, root, true, env, request)).usable)
  assert.equal(count, 1)
  const bad = async () => {
    throw Error()
  }
  assert.equal((await balance(b, root, true, env, bad)).stale, true)
  assert.equal((await balance(b, root, true, { ...env, DEEPSEEK_API_KEY: 'other' }, bad)).available, false)
})
