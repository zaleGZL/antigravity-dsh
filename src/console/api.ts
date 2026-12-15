import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { check, hash, atomic, privateDir } from '../core/common.js'
import { conversation, type StateStore } from '../core/state.js'
import { catalog, observe } from '../adapters/dsh/history.js'
import { selectionOptions } from '../adapters/dsh/models.js'
import { summary } from '../core/runner.js'
import { args } from '../cli/args.js'
import { command } from '../cli/commands.js'
import { diff, safeFile } from '../git/workspace.js'
import { render, page } from './render.js'
import { balance } from './balance.js'
export function grant(db: StateStore, conv: string, workspace: string | undefined, root: string) {
  const token = randomBytes(24).toString('hex')
  atomic(join(privateDir(join(db.base, 'panels')), hash(token)), {
    conv,
    workspace,
    root,
    until: Date.now() + 3600000,
  })
  return { url: 'sidecar://dsh-collaborator/dsh-console/?ticket=' + token, ticket: token }
}
type Req = Record<string, string>
export async function api(db: StateStore, route: string, q: Req) {
  check(q.ticket && /^[a-f0-9]{48}$/.test(q.ticket), '请从当前对话重新打开控制台')
  const file = join(db.base, 'panels', hash(q.ticket))
  check(existsSync(file), '面板授权不存在')
  const auth = JSON.parse(readFileSync(file, 'utf8'))
  const conv = conversation(q.conv)
  check(auth.until > Date.now() && auth.conv === conv, '当前对话与授权不符')
  const b = db.find(conv)
  check(!b || b.root === auth.root, '已切换数据来源，请重新打开控制台')
  const common = ['--conv-id', q.conv, '--revision', String(b?.revision ?? 0)]
  if (b) common.push('--binding-id', b.bid)
  if (route === 'options') {
    if (q.poll === '1' && b && b.bid === q.bid && String(b.revision) === q.rev) return { binding: b }
    return { workspace: auth.workspace, ...(await selectionOptions(auth.root)), binding: b ?? null }
  }
  check((b?.bid ?? '') === (q.bid || '') && String(b?.revision ?? 0) === String(q.rev), '绑定已更新，请刷新')
  for (const k of ['before', 'since', 'offset'])
    if (q[k] !== undefined) check(/^\d{1,10}$/.test(q[k]), '无效分页')
  const skip = Number(q.offset ?? 0)
  check(Number.isSafeInteger(skip) && skip >= 0, '无效分页')
  if (route === 'sessions') {
    const cat = await catalog(auth.root)
    const sessions = cat.sessions.filter(
      (s) =>
        !s.archived &&
        (!q.project || (q.project === '-' ? !s.project : s.project === q.project)) &&
        (!q.search || [s.title, s.workspace, s.id].join(' ').toLowerCase().includes(q.search.toLowerCase())),
    )
    return {
      projects: cat.projects,
      known: cat.known,
      total: sessions.length,
      sessions: sessions.slice(skip, skip + 40),
    }
  }
  if (route === 'bind') {
    const cat = await catalog(auth.root)
    const s = q.session && cat.sessions.find((s) => s.id === q.session && !s.archived)
    check(!q.session || s, '无效会话')
    const p = cat.projects.find((p) => p.id === q.project)
    check(!q.project || q.project === '-' || p, '项目不存在')
    check(!s || !q.project || (p ? s.project === p.id : !s.project), '项目与会话不符')
    const dir = s ? (await observe(auth.root, s.id)).cwd : p?.path || auth.workspace
    check(dir && (!q.workspace || resolve(q.workspace) === dir), '未选择可用工作区')
    const argv = ['bind', dir, ...common, '--dsh-home', auth.root]
    const keys = q.autoRoute === '1' ? ['mode', 'session'] : ['mode', 'session', 'provider', 'model', 'effort']
    for (const key of keys) if (q[key]) argv.push('--' + key, q[key])
    return command(args(argv), db)
  }
  if (!b && route === 'status') return { binding: null }
  check(b, '当前对话未绑定')
  if (route === 'stop' || route === 'exit' || route === 'rename') {
    const flags = route === 'stop' ? ['--run-id', q.rid] : route === 'rename' ? ['--title', q.title] : []
    return command(args([route, ...common, ...flags]), db)
  }
  if (route === 'diff') {
    if (q.preview) {
      check(
        safeFile(b.workspace, q.preview) && diff(b.workspace, q.preview).files[0]?.name === q.preview,
        '无效路径',
      )
      const file = join(b.workspace, q.preview)
      check(statSync(file).size <= 1024 * 1024, '附件过大')
      const buf = readFileSync(file),
        head = buf.toString('hex', 0, 8)
      const mime = head === '89504e470d0a1a0a' ? 'png' : head.startsWith('ffd8ff') ? 'jpeg' : null
      check(mime, '仅预览已授权的 PNG 或 JPEG')
      return { image: 'data:image/' + mime + ';base64,' + buf.toString('base64') }
    }
    return diff(b.workspace, q.path || undefined)
  }
  if (route === 'quota') return balance(b, db.base, q.enabled === '1')
  check(route === 'status', '未知查询')
  db.recover(b)
  const r = q.rid ? db.run(b, q.rid) : db.list(b)[0]
  const before = q.before ? Number(q.before) : undefined,
    since = q.since ? Number(q.since) : undefined
  if (q.history === '1' && b.session) {
    const h = await observe(b.root, b.session)
    const chunk = page(h.messages, before, since)
    return { ...chunk, items: chunk.items.map((m) => ({ kind: m.role, html: render(m.text) })) }
  }
  if (!r) return { binding: b, run: null, items: [] }
  const runDir = join(db.base, 'runs', r.rid)
  const events = join(runDir, 'events.jsonl'),
    report = join(runDir, 'report.json')
  const records = existsSync(events)
    ? readFileSync(events, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)]
          } catch {
            return []
          }
        })
    : []
  const chunk = page(records, before, since)
  return {
    binding: b,
    run: summary(r),
    usage: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).usage : undefined,
    ...chunk,
    items: chunk.items.map((e) => ({ kind: e.kind, html: render(e.text) })),
  }
}
