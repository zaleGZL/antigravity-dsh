import { spawnSync } from 'node:child_process'
import { join, relative, resolve, isAbsolute } from 'node:path'
import fs from 'node:fs'
import { check, directory, hash, id, privateDir, redact } from '../core/common.js'
import { active, type StateStore } from '../core/state.js'

function git(cwd: string, ...args: string[]) {
  const p = spawnSync(
    'git',
    [
      '--no-optional-locks',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
      ...args,
    ],
    { cwd, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
  )
  return p.status === 0 ? p.stdout : undefined
}
export function safeFile(dir: string, name: string) {
  if (
    !name ||
    isAbsolute(name) ||
    /(^|[\\/])(?:\.git|\.ssh|\.env[^/]*|\.\.)([\\/]|$)|password|secrets?|credentials?|id_rsa|token|\.pem$|\.key$|\.p12$|\.npmrc/i.test(
      name,
    )
  )
    return false
  const path = resolve(dir, name)
  if (!fs.existsSync(path)) return true
  if (fs.lstatSync(path).isSymbolicLink()) return false
  const rel = relative(dir, fs.realpathSync(path))
  return !rel.startsWith('..') && !isAbsolute(rel)
}
function fingerprint(dir: string, name: string) {
  const path = resolve(dir, name)
  if (!safeFile(dir, name)) return 'restricted'
  const stat = fs.statSync(path, { throwIfNoEntry: false })
  if (!stat) return 'missing'
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return 'metadata:' + stat.size + '/' + stat.mtimeMs
  return hash(fs.readFileSync(path))
}
export function snapshot(dir: string) {
  const head = git(dir, 'rev-parse', '--verify', 'HEAD')?.trim()
  const status = git(dir, 'status', '--porcelain=v1', '-z', '-uall', '--', '.')
  const files: Record<string, { status: string; index?: string; digest: string; from?: string }> =
    Object.create(null)
  if (status === undefined) return { files, head, warning: '非 Git 目录或无法取得状态' }
  const top = git(dir, 'rev-parse', '--show-toplevel')?.trim() || dir
  const entries = status.split('\0')
  for (let i = 0; i < entries.length; i++) {
    const line = entries[i]
    if (!line) continue
    const flag = line.slice(0, 2),
      file = relative(dir, resolve(top, line.slice(3)))
    const from = /[RC]/.test(flag) ? entries[++i] : undefined
    files[file] = {
      status: flag,
      from,
      index: flag[0] !== ' ' ? git(dir, 'ls-files', '-s', '--', file)?.trim() : undefined,
      digest: fingerprint(dir, file),
    }
  }
  return { head, files, warning: head ? undefined : '无首个提交，仅有文件证据' }
}
export type Snapshot = ReturnType<typeof snapshot>
export function changes(before: Snapshot, after: Snapshot) {
  const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  return [...names].map((path) => {
    const a = before.files[path],
      b = after.files[path]
    const same = JSON.stringify(a) === JSON.stringify(b)
    const origin =
      before.head !== after.head || b?.digest === 'restricted'
        ? '混合或待核对'
        : !a
          ? '本轮新增变化'
          : same
            ? '原有'
            : '混合或待核对'
    return { path, origin, status: b?.status ?? '已还原', changed: !same }
  })
}
export function diff(dir: string, only?: string, inline = false, base?: string) {
  let names = Object.keys(snapshot(dir).files)
  const range: string[] = []
  if (base) {
    check(!base.startsWith('-') && !!git(dir, 'check-ref-format', '--branch', base), '无效比较分支')
    const merge = git(dir, 'merge-base', '--all', base, 'HEAD')?.trim()
    check(merge && /^[a-f0-9]{40,64}$/.test(merge), '未找到唯一共同祖先')
    range.push(merge, 'HEAD')
    const list = git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', ...range, '--', '.')
    check(list !== undefined, '无法取得比较文件')
    const top = git(dir, 'rev-parse', '--show-toplevel')!.trim()
    names = list
      .split('\0')
      .filter(Boolean)
      .map((n) => relative(dir, join(top, n)))
  }
  if (only) {
    check(names.includes(only), '不在当前差异范围')
    names = [only]
  }
  let remaining = 128 * 1024,
    lines = inline ? 120 : Infinity,
    truncated = false
  const files = names.map((name) => {
    if (!safeFile(dir, name)) return { name, omitted: '敏感或越界' }
    if (!remaining || lines <= 0) {
      truncated = true
      return { name, omitted: '已截断' }
    }
    const cmd = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
    const chunks = base
      ? [git(dir, ...cmd, ...range, '--', name)]
      : [git(dir, ...cmd, '--cached', '--', name), git(dir, ...cmd, '--', name)]
    if (chunks.includes(undefined)) return { name, omitted: '无法安全取得差异' }
    let patch = chunks.join('\n').trim()
    if (!patch) {
      const file = join(dir, name),
        stat = fs.statSync(file, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > 1024 * 1024) return { name, omitted: '非普通文件或超限' }
      patch = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((s) => '+' + s)
        .join('\n')
    }
    if (patch.includes('\0') || /Binary files .* differ/.test(patch)) return { name, omitted: '二进制' }
    if (/PRIVATE KEY|(?:api[_-]?key|password|token)\s*[:=]|sk-[\w-]{10}/i.test(patch))
      return { name, omitted: '可能含凭据' }
    const all = redact(patch).split('\n')
    let text = all.slice(0, lines).join('\n')
    if (all.length > lines) truncated = true
    if (Buffer.byteLength(text) > remaining) {
      text = Buffer.from(text)
        .subarray(0, remaining)
        .toString()
        .replace(/\uFFFD$/, '')
      truncated = true
    }
    remaining -= Buffer.byteLength(text)
    lines -= text.split('\n').length
    return {
      name,
      patch: text,
      added: all.filter((l) => /^\+(?!\+\+)/.test(l)).length,
      removed: all.filter((l) => /^-(?!--)/.test(l)).length,
    }
  })
  return { files, truncated, range }
}
export function createTree(db: StateStore, repo: string) {
  check(git(repo, 'rev-parse', '--verify', 'HEAD'), '工作树需要已有提交')
  const branch = 'dsh/' + id(),
    dir = join(privateDir(join(db.base, 'trees')), branch.slice(4))
  check(git(repo, 'worktree', 'add', '-b', branch, dir, 'HEAD') !== undefined, '创建工作树失败')
  const actual = directory(dir)
  check(directory(git(actual, 'rev-parse', '--show-toplevel')!.trim()) === actual, '工作树目录不符')
  db.db.prepare('INSERT INTO trees VALUES(?,?,?)').run(actual, repo, branch)
  return actual
}
export function cleanup(db: StateStore, p: string, force: boolean, deleteBranch: boolean) {
  const dir = directory(p)
  const tree = db.db.prepare('SELECT * FROM trees WHERE dir=?').get(dir)
  check(tree && !db.list().some((r) => active(r) && r.workspace === dir), '工作树未知或仍在运行')
  const repo = String(tree.repo),
    branch = String(tree.branch)
  const wt = git(repo, 'worktree', 'list', '--porcelain') ?? ''
  check(
    !wt.startsWith('worktree ' + dir + '\n') &&
      wt.includes('worktree ' + dir + '\n') &&
      git(dir, 'branch', '--show-current')?.trim() === branch,
    '禁止清理主检出或归属不符的工作树',
  )
  const clean =
    git(dir, 'status', '--porcelain', '--ignored') === '' &&
    git(repo, 'merge-base', '--is-ancestor', branch, 'HEAD') !== undefined
  check(clean || force, '有未提交内容或未合并提交，需核实目录并明确确认丢失风险')
  check(git(repo, 'worktree', 'remove', ...(force ? ['--force'] : []), dir) !== undefined, '清理失败')
  db.db.prepare('DELETE FROM trees WHERE dir=?').run(dir)
  if (deleteBranch) check(git(repo, 'branch', force ? '-D' : '-d', branch) !== undefined, '分支已保留')
  return { removed: dir, branch, deleteBranch }
}
