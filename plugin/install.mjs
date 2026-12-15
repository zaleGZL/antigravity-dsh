import fs from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
const flags = ['dry-run', 'uninstall', 'symlink', 'upgrade', 'disable', 'enable', 'help']
const { values: v } = parseArgs({
  options: {
    ...Object.fromEntries(flags.map((k) => [k, { type: 'boolean' }])),
    rollback: { type: 'string' },
  },
})
const base = resolve(process.env.TARGET_HOME || homedir())
const src = dirname(fileURLToPath(import.meta.url))
const name = 'dsh-collaborator'
const dest = join(base, '.gemini/config/plugins', name)
const vault = join(base, '.gemini/config/.dsh-versions')
const off = join(vault, 'disabled')
const state = resolve(process.env.AGY_DSH_HOME || join(base, '.antigravity-dsh'))
const dbpath = join(state, 'state.sqlite')
const ops = ['uninstall', 'disable', 'enable', 'rollback', 'upgrade'].filter((k) => v[k])
function assert(ok, msg) {
  if (!ok) throw Error(msg)
}
function present(path) {
  return !!fs.lstatSync(path, { throwIfNoEntry: false })
}
function manifest(dir) {
  assert(fs.lstatSync(dir).isDirectory(), '目标不是独立插件目录')
  const m = JSON.parse(fs.readFileSync(join(dir, 'plugin.json'), 'utf8'))
  assert(m.name === name && /^[\w.-]+$/.test(m.version), '目标非本插件')
  return m
}
function verify(dir) {
  const { version } = manifest(dir)
  const release = JSON.parse(fs.readFileSync(join(dir, 'runtime/release.json'), 'utf8'))
  assert(version === release.version, '版本不匹配')
  for (const name of [
    'runtime/cli/main.js',
    'runtime/package.json',
    'runtime/package-lock.json',
    'hooks.json',
    'sidecars/dsh-console/index.html',
    'skills/dsh/SKILL.md',
  ])
    assert(release.files[name], '缺少 ' + name)
  for (const [key, sum] of Object.entries(release.files)) {
    assert(!key.includes('..') && !key.startsWith('/'), '非法包路径')
    const content = fs.readFileSync(join(dir, key))
    assert(createHash('sha256').update(content).digest('hex') === sum, '校验失败 ' + key)
  }
  return version
}
function checkRuns() {
  if (!present(dbpath)) return
  const db = new DatabaseSync(dbpath, { readOnly: true })
  try {
    const active = db
      .prepare(
        "SELECT rid FROM runs WHERE json_extract(body,'$.state') NOT IN ('done','cancelled','error','interrupted')",
      )
      .all()
    assert(!active.length, '请先核对未结任务 ' + active.map((r) => r.rid).join(', '))
  } finally {
    db.close()
  }
}
function probe(dir) {
  const status = JSON.parse(
    execFileSync(process.execPath, [join(dir, 'runtime/cli/main.js'), 'doctor'], {
      encoding: 'utf8',
      timeout: 15000,
    }),
  )
  assert(status.compatible, '依赖不兼容 ' + status.repair)
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./cli/commands.js');await import('./console/api.js')"],
    { cwd: join(dir, 'runtime'), timeout: 20000 },
  )
}
function install() {
  if (v.help) {
    console.log(
      'install [--dry-run] [--symlink] [--upgrade | --rollback 版本 | --disable | --enable | --uninstall]',
    )
    return
  }
  assert(ops.length <= 1, '只能选择一个维护操作')
  const action = ops[0] || 'install'
  if (v.rollback) assert(/^\d+\.\d+\.\d+[\w.-]*$/.test(v.rollback), '请指定回滚版本')
  const source = v.rollback ? join(vault, 'v' + v.rollback) : v.enable ? off : src
  console.log(
    JSON.stringify({
      action,
      source,
      dest,
      link: v.symlink ? join(source, 'runtime') : null,
      preview: !!v['dry-run'],
    }),
  )
  if (v['dry-run']) return
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  assert(
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
      major > 26 ||
      (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))),
    '需要独立 Node ^24.22.3 或 >=26.13.1',
  )
  checkRuns()
  if (present(dest)) manifest(dest)
  if (present(off)) manifest(off)
  if (v.uninstall) {
    for (const p of [dest, off])
      if (present(p)) {
        const tmp = join(dirname(p), '.remove-' + randomUUID())
        fs.renameSync(p, tmp)
        fs.rmSync(tmp, { recursive: true })
      }
    return
  }
  assert(!(present(off) && !v.enable), '插件已停用，请先 --enable')
  fs.mkdirSync(vault, { recursive: true, mode: 0o700 })
  fs.mkdirSync(dirname(dest), { recursive: true })
  if (v.disable) {
    fs.renameSync(dest, off)
    return
  }
  assert(!v.enable || !present(dest), '插件已启用')
  const version = verify(source)
  const move = !!v.rollback || !!v.enable
  const tmp = move ? source : fs.mkdtempSync(join(vault, 'stage-'))
  let backup,
    switched = false,
    maintenance
  try {
    if (!move) {
      const release = JSON.parse(fs.readFileSync(join(source, 'runtime/release.json'), 'utf8'))
      for (const rel of [...Object.keys(release.files), 'runtime/release.json']) {
        if (v.symlink && rel.startsWith('runtime/')) continue
        const path = join(tmp, rel)
        fs.mkdirSync(dirname(path), { recursive: true })
        fs.copyFileSync(join(source, rel), path)
      }
      if (v.symlink) fs.symlinkSync(join(source, 'runtime'), join(tmp, 'runtime'), 'junction')
      else {
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        execFileSync(
          npm,
          ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', '--ignore-scripts'],
          { cwd: join(tmp, 'runtime'), stdio: 'inherit', shell: process.platform === 'win32' },
        )
      }
      verify(tmp)
    }
    fs.writeFileSync(join(tmp, '.node-path'), process.execPath, { mode: 0o600 })
    probe(tmp)
    checkRuns()
    if (present(dest)) {
      const old = manifest(dest).version
      backup = join(vault, 'v' + old)
      if (present(backup)) backup += '-' + randomUUID()
      if (present(dbpath)) {
        const copy = join(vault, 'state-' + randomUUID() + '.sqlite')
        const lab = fs.mkdtempSync(join(vault, 'migration-'))
        try {
          maintenance = new DatabaseSync(dbpath)
          maintenance.prepare('VACUUM INTO ?').run(copy)
          fs.chmodSync(copy, 0o600)
          fs.copyFileSync(copy, join(lab, 'state.sqlite'))
          execFileSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              "const {StateStore}=await import('./core/state.js');const store=new StateStore(process.argv[1]);store.list();store.db.close()",
              lab,
            ],
            { cwd: join(tmp, 'runtime'), timeout: 10000, stdio: 'pipe' },
          )
          maintenance.exec('BEGIN IMMEDIATE')
          checkRuns()
        } finally {
          fs.rmSync(lab, { recursive: true, force: true })
        }
      }
      fs.renameSync(dest, backup)
    }
    fs.renameSync(tmp, dest)
    switched = true
    probe(dest)
    console.log(JSON.stringify({ installed: dest, version, backup }))
  } catch (e) {
    if (switched) fs.renameSync(dest, tmp)
    if (backup && present(backup) && !present(dest)) fs.renameSync(backup, dest)
    throw e
  } finally {
    maintenance?.close()
    if (!move && present(tmp)) fs.rmSync(tmp, { recursive: true, force: true })
  }
}
try {
  install()
} catch (e) {
  console.error('安装或维护失败', e.message, '备份目录', vault)
  process.exitCode = 1
}
