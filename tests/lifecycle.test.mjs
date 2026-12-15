import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import fs from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { fixture } from './fixture.mjs'
import { initShared } from '../plugin/runtime/cli/shared.js'
import { StateStore } from '../plugin/runtime/core/state.js'

test('共享初始化与本地排除保持现有内容', (t) => {
  const { dir } = fixture(t)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  fs.mkdirSync(join(dir, '.agents'))
  for (const p of ['AGENTS.md', '.agents/state.md', '.agents/hooks.json'])
    fs.writeFileSync(join(dir, p), '保留')
  initShared(dir, true)
  assert.equal(initShared(dir, true).created.length, 0)
  for (const p of ['AGENTS.md', '.agents/state.md', '.agents/hooks.json'])
    assert.equal(fs.readFileSync(join(dir, p), 'utf8'), '保留')
  assert.equal(fs.readFileSync(join(dir, '.git/info/exclude'), 'utf8').split('/.agents/state.md').length, 2)
  assert.equal(fs.existsSync(join(dir, '.gitignore')), false)
})
test('A12 预演无副作用，链接安装、回滚、停用、启用和卸载', (t) => {
  const { root, env, dir } = fixture(t)
  const target = join(root, 'isolated')
  const installed = join(target, '.gemini/config/plugins/dsh-collaborator')
  const install = (args, ok = true, script = 'plugin/install.mjs', preload = []) => {
    const p = spawnSync(process.execPath, [...preload, script, ...args], {
      env: { ...env, TARGET_HOME: target },
      encoding: 'utf8',
    })
    assert.equal(p.status === 0, ok, p.stderr)
  }
  for (const action of [[], ['--upgrade'], ['--uninstall']]) install([...action, '--dry-run'])
  assert.ok(!fs.existsSync(target))
  const sibling = join(target, '.gemini/config/plugins/codex-collaborator')
  fs.mkdirSync(sibling, { recursive: true })
  fs.writeFileSync(join(sibling, 'marker'), 'keep')
  install(['--symlink'])
  assert.ok(fs.lstatSync(join(installed, 'runtime')).isSymbolicLink())
  const { logo } = JSON.parse(fs.readFileSync(join(installed, 'plugin.json'), 'utf8'))
  assert.equal(logo, 'assets/logo.svg')
  assert.deepEqual(fs.readFileSync(join(installed, logo)), fs.readFileSync(join('plugin', logo)))
  const alias = join(root, 'linked plugin')
  fs.symlinkSync(installed, alias, 'junction')
  const listed = execFileSync(
    process.execPath,
    [join(alias, 'skills/dsh/scripts/launch.mjs'), 'list-options'],
    {
      env,
      encoding: 'utf8',
    },
  )
  assert.ok(JSON.parse(listed).models.length)
  assert.ok(!fs.existsSync('plugin/.node-path'))
  const db = new StateStore(env.AGY_DSH_HOME)
  const b = db.bind('x', { workspace: dir, root, mode: 'delegate' }).binding
  const { run } = db.register(b, 'r', 'execute')
  install(['--uninstall'], false)
  db.stop(b, run.rid)
  db.db.close()
  const corrupted = join(root, 'corrupted')
  fs.cpSync('plugin', corrupted, { recursive: true })
  fs.appendFileSync(join(corrupted, 'hooks.json'), 'tampered')
  install(['--upgrade', '--symlink'], false, join(corrupted, 'install.mjs'))
  assert.ok(fs.existsSync(installed))
  const inject = join(root, 'inject.mjs')
  const before = fs.readFileSync(join(env.AGY_DSH_HOME, 'state.sqlite'))
  for (const stage of ['migration', 'replace']) {
    fs.writeFileSync(
      inject,
      stage === 'replace'
        ? "import fs from 'node:fs';const rename=fs.renameSync;fs.renameSync=(a,b)=>{if(a.includes('stage-'))throw Error('injected replace failure');return rename(a,b)}"
        : "import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module'; const run=cp.execFileSync;cp.execFileSync=(cmd,args,opts)=>{if(args.join(' ').includes('StateStore'))throw Error('injected migration failure');return run(cmd,args,opts)};syncBuiltinESMExports()",
    )
    install(['--upgrade', '--symlink'], false, 'plugin/install.mjs', ['--import', inject])
    assert.ok(fs.existsSync(join(installed, 'plugin.json')))
    assert.deepEqual(fs.readFileSync(join(env.AGY_DSH_HOME, 'state.sqlite')), before)
  }
  install(['--upgrade', '--symlink'])
  install(['--rollback', '0.1.0'])
  install(['--disable'])
  assert.ok(!fs.existsSync(installed))
  install(['--enable'])
  assert.ok(fs.existsSync(installed))
  install(['--uninstall'])
  assert.ok(!fs.existsSync(installed))
  assert.ok(fs.existsSync(join(sibling, 'marker')))
  assert.ok(fs.existsSync(join(env.AGY_DSH_HOME, 'state.sqlite')))
  assert.ok(fs.existsSync('plugin/runtime/cli/main.js'))
})
