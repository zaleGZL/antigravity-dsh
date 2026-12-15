import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { fixture, fakeModel } from './fixture.mjs'
import { doctor } from '../plugin/runtime/cli/doctor.js'
import { launch } from '../plugin/runtime/adapters/dsh/launch.js'

test('启动脚本保留参数和退出状态', (t) => {
  const { dir, env } = fixture(t)
  cpSync('plugin/skills', join(dir, 'skills'), { recursive: true })
  mkdirSync(join(dir, 'runtime/cli'), { recursive: true })
  writeFileSync(
    join(dir, 'runtime/cli/main.js'),
    'console.log(JSON.stringify(process.argv.slice(3)));process.exitCode=Number(process.argv[2])',
  )
  const args = ['--prompt', '中文 "值"', '--image', '第 一.png', '--image', '第二.png']
  const ps = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0
  if (!ps) t.diagnostic('本机未装 PowerShell，仅验证 Bash')
  for (const shell of [...(process.platform === 'win32' ? [] : ['bash']), ...(ps ? ['pwsh'] : [])])
    for (const code of [0, 1, 2, 4, 5, 130]) {
      const ps = shell === 'pwsh'
      const cmd = join(dir, 'skills/dsh/scripts/run-dsh.' + (ps ? 'ps1' : 'sh'))
      const r = spawnSync(shell, [...(ps ? ['-NoProfile', '-File'] : []), cmd, String(code), ...args], {
        env,
        encoding: 'utf8',
      })
      assert.equal(r.status, code, r.stderr)
      assert.deepEqual(JSON.parse(r.stdout), args)
    }
})
test('本地体检不宣称已认证', () => {
  const r = doctor({ DEEPSEEK_API_KEY: 'configured' }, '22.23.2')
  assert.equal(r.compatible, false)
  assert.match(r.auth, /未验证/)
  assert.match(r.panel, /文字/)
  assert.match(r.desktop, /未验证/)
})
test('SDK 对同一原生会话独占写权，恢复不触发额外推理', { timeout: 45000 }, async (t) => {
  const { dir, env, root } = fixture(t)
  env.AGY_DSH_LOCAL = '1'
  const calls = await fakeModel(t, env)
  const sid = 'session-' + crypto.randomUUID()
  const open = async () => {
    const work = join(root, crypto.randomUUID())
    mkdirSync(work)
    writeFileSync(join(work, 'control.json'), JSON.stringify({ sid, permission: 'workspace-write' }))
    const c = launch(dir, env.DSH_HOME, work, false, env)
    t.after(() => c.close())
    c.start()
    await c.initialize({ cwd: dir, provider: 'deepseek-official', model: 'deepseek-flash' })
    return c
  }
  const c = await open()
  await c.prompt(sid, [{ type: 'text', text: '第一次' }])
  await c.request('session/wait', { sessionId: sid })
  const b = await open()
  await assert.rejects(b.resumeSession(sid, { permissionMode: 'workspace-write' }), /owned|locked|handle/)
  await b.close()
  await c.close()
  const d = await open()
  await d.resumeSession(sid, { permissionMode: 'workspace-write' })
  assert.equal(calls.length, 1)
  await d.close()
})
