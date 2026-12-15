import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { args, type Args } from './args.js'
import { StateStore, conversation, notify, type Binding, type Target } from '../core/state.js'
import { check, Failure, directory, dataHome, id, privateDir, atomic, redact } from '../core/common.js'
import { run, summary, answer } from '../core/runner.js'
import { catalog, observe, selectSession, summarize } from '../adapters/dsh/history.js'
import {
  isSameRoute,
  localOptions,
  modelSettings,
  preferredDefaultRoute,
  selectionOptions,
} from '../adapters/dsh/models.js'
import { choose, options } from '../adapters/dsh/input.js'
import { launch } from '../adapters/dsh/launch.js'
import { diff, cleanup, snapshot } from '../git/workspace.js'
import { intent } from '../core/workflow.js'

async function rename(db: StateStore, b: Binding, title: string) {
  check(title.trim() && Buffer.byteLength(title) <= 80, '标题须为 1 至 80 字节')
  let status = b.session ? '本地别名' : '待同步'
  if (b.session && b.mode === 'delegate') {
    const work = privateDir(join(db.base, 'rename-' + id()))
    try {
      const h = await selectSession(b)
      check(!h.pending, '有待处理输入')
      const settings = modelSettings(b.root)
      const { models, defaultRoute } = await localOptions(b.root, settings)
      const baseRoute =
        !b.explicitRoute && isSameRoute(b.route, preferredDefaultRoute) ? defaultRoute : (b.route ?? h.route)
      const route = choose(args([]), baseRoute, models, defaultRoute)
      atomic(join(work, 'control.json'), { sid: b.session, permission: 'workspace-write', title })
      const client = launch(b.workspace, b.root, work, false, process.env, {
        provider: route.provider,
        settings,
      })
      try {
        client.start()
        await client.initialize({
          cwd: b.workspace,
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.effort as any,
        })
        await client.resumeSession(b.session, { permissionMode: 'workspace-write' })
      } finally {
        await client.close()
      }
      if ((await catalog(b.root)).sessions.find((s) => s.id === b.session)?.title === title) status = '已同步'
    } catch {
      status = '本地别名'
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }
  db.transaction(() => {
    const cur = db.binding(b.conv, b.bid, b.revision)
    db.save({
      ...cur,
      title: status === '本地别名' ? cur.title : title,
      alias: status === '本地别名' ? title : undefined,
      revision: cur.revision + 1,
    })
  })
  return { status, title }
}
export async function command(a: Args, db: StateStore): Promise<object> {
  const c = a.s('conv-id') ? conversation(a.s('conv-id')) : undefined
  const current = c ? db.find(c) : undefined
  if (a.cmd === 'init-shared')
    return (await import('./shared.js')).initShared(a.target || process.cwd(), a.has('exclude-state'))
  const root = resolve(a.s('dsh-home') || current?.root || dataHome())
  const cmd =
    a.cmd === 'set-status'
      ? a.s('status') === 'ready'
        ? 'bind'
        : a.s('status') === 'exited'
          ? 'exit'
          : 'invalid'
      : a.cmd
  const target = a.target || a.s('workspace')
  const n = a.num('limit', 30, 400),
    start = a.num('offset', 0)
  const operation = ['execute', 'resume', 'fork', 'review'].includes(cmd)
  if (cmd === 'panel') {
    const { api } = await import('../console/api.js')
    return api(db, a.target || '', JSON.parse(readFileSync(0, 'utf8')))
  }
  if (cmd === 'select' && c) {
    const { grant } = await import('../console/api.js')
    const workspace = target ? directory(target) : current?.workspace
    const panel = grant(db, c, workspace, root)
    const choices = (await command(args(['select', '--dsh-home', root]), db)) as object
    return { ...choices, ...panel }
  }
  if (cmd === 'hook') {
    if (!current) return {}
    const payload = JSON.parse(readFileSync(0, 'utf8'))
    const input = String(payload.userInput ?? payload.prompt ?? payload.input ?? '')
    if (intent(input, true).action === 'select' || input.includes('/dsh')) return {}
    return notify(db, current)
  }
  if (cmd === 'list-options')
    return {
      ...(current?.mode === 'antigravity-only' ? { models: [] } : await localOptions(root)),
      tier: '由服务商决定',
      source: 'DSH 本地模型配置，未验证认证',
    }
  if (cmd === 'sync-options') {
    if (current?.mode === 'antigravity-only') throw new Failure('AGY_ONLY', '已关闭在线刷新', 5)
    return { models: await options(current?.workspace || directory(target || process.cwd()), root) }
  }
  if (['list-projects', 'list-sessions', 'select'].includes(cmd)) {
    const { sessions, projects, known, source } = await catalog(root)
    const term = (a.s('search') || '').toLowerCase()
    const filter = (v: unknown) => JSON.stringify(v).toLowerCase().includes(term)
    const rows = sessions.filter(
      (s) =>
        filter(s) &&
        (!a.has('unassigned') || !s.project) &&
        (!target || a.has('all') || s.workspace === resolve(target)),
    )
    const items = cmd === 'list-projects' ? projects.filter(filter) : rows
    const result = { source, known, total: items.length, items: items.slice(start, start + n) }
    if (cmd !== 'select') return result
    return {
      ...result,
      projects,
      ...(await selectionOptions(root)),
      choices: [
        '当前项目新建',
        ...rows.slice(start, start + n).map((s) => s.title + ' · ' + s.workspace + ' · ' + s.id),
      ].map((label, i) => ({ number: i + 1, label })),
      modes: ['delegate', 'antigravity-only'],
      operations: ['bind', 'resume', 'rename', 'status', 'diff', 'stop', 'select', 'exit'],
    }
  }
  if (cmd === 'show-session') {
    const sid = a.target || a.s('session') || current?.session
    check(sid, '缺少会话')
    const h = await observe(root, sid)
    return {
      ...summarize(h.messages, current?.mode === 'antigravity-only', a.num('turns', 8)),
      workspace: h.cwd,
      pending: h.pending,
      activity: h.activity,
      records: h.messages.slice(start, start + n),
      next: start + n < h.messages.length ? start + n : null,
    }
  }
  if (cmd === 'cleanup-worktree') {
    check(target, '需指定工作树路径')
    return cleanup(
      db,
      target,
      a.has('force') && a.has('confirmed'),
      a.has('delete-branch') && a.has('confirmed'),
    )
  }
  if (operation && a.has('one-shot')) {
    check(
      !c && !current && target && ['execute', 'review'].includes(cmd),
      '一次性操作须显式指定新建或审查目标',
    )
    const temp = conversation('conv-once-' + id())
    const explicitRoute = !!(a.s('provider') || a.s('model') || a.s('effort'))
    const { models, defaultRoute } = await localOptions(root)
    const route = choose(a, undefined, models, defaultRoute)
    const b = db.bind(temp, { workspace: target, root, mode: 'delegate', route, explicitRoute })!.binding
    try {
      return await run(db, b, a)
    } finally {
      if (!db.list(b).some((r) => r.state === 'unknown')) db.bind(temp, undefined)
    }
  }
  check(c, '请提供 --conv-id')
  const revision = a.s('revision') !== undefined ? a.num('revision', 0) : undefined
  if (cmd === 'bind') {
    const mode = a.s('mode') || 'delegate',
      session = a.s('session')
    check(mode === 'delegate' || mode === 'antigravity-only', '无效执行模式')
    const h = session ? await observe(root, session) : undefined
    const workspace = directory(target || h?.cwd || process.cwd())
    if (h && mode === 'delegate')
      check(!h.remote && h.preset === 'standard' && directory(h.cwd) === workspace, '只能接手目录或只读导入')
    const available = mode === 'delegate' ? await localOptions(root) : undefined
    const explicitArg = !!(a.s('provider') || a.s('model') || a.s('effort'))
    const historyRoute =
      !explicitArg && isSameRoute(h?.route, preferredDefaultRoute) ? available?.defaultRoute : h?.route
    const explicitRoute = explicitArg || (!!h?.route && !isSameRoute(h.route, preferredDefaultRoute))
    const selection: Target = {
      workspace,
      root,
      mode,
      session,
      route: available ? choose(a, historyRoute, available.models, available.defaultRoute) : undefined,
      explicitRoute: available ? explicitRoute : undefined,
      title: a.s('title'),
    }
    const result = db.bind(c, selection, revision ?? current?.revision ?? 0)!
    return { ...result, imported: Math.min(8, h?.messages.length ?? 0) }
  }
  if (cmd === 'status' && !current) return { bound: false }
  const b = db.binding(c, a.s('binding-id'), revision)
  if (operation && b.mode === 'antigravity-only') throw new Failure('AGY_ONLY', '仅用 Antigravity', 5)
  check(!a.s('dsh-home') || root === b.root, '数据来源与绑定不符')
  if (cmd === 'confirm') {
    const h = b.session ? await observe(root, b.session) : undefined
    db.consume(b, a.s('receipt') || '')
    return {
      binding: b,
      ...summarize(h?.messages || [], b.mode === 'antigravity-only'),
      ...(b.mode === 'antigravity-only' ? { git: snapshot(b.workspace) } : {}),
    }
  }
  if (cmd === 'approve') {
    const plan = a.s('plan')
    check(plan && a.has('confirmed'), '批准需明确确认和方案路径')
    return { approval: db.approve(b, plan) }
  }
  if (cmd === 'exit') {
    db.bind(c, undefined, b.revision)
    return { exited: true }
  }
  if (cmd === 'quota') return (await import('../console/balance.js')).balance(b, db.base, a.has('balance'))
  if (cmd === 'diff') return diff(b.workspace, a.s('target'), true)
  if (cmd === 'rename') return rename(db, b, a.s('title') || '')
  if (operation) return run(db, b, a)
  db.recover(b)
  const rid = a.s('run-id') || db.list(b)[0]?.rid
  if (cmd === 'status') {
    const r = rid ? db.run(b, rid) : undefined
    const eventsLog = r ? join(db.base, 'runs', r.rid, 'events.jsonl') : undefined
    return {
      bound: true,
      binding: b,
      run: r
        ? {
            ...summary(r),
            ...(eventsLog && existsSync(eventsLog) ? { events_log: eventsLog } : {}),
          }
        : null,
    }
  }
  check(rid && a.s('run-id'), '请指定 --run-id')
  if (cmd === 'stop') return summary(db.stop(b, rid))
  if (cmd === 'answer')
    return answer(
      db,
      b,
      rid,
      a.s('question-id') || '',
      a.has('allow') ? 'allow' : a.has('cancel') ? '' : a.s('answer') || '',
    )
  if (cmd === 'reconcile') {
    check(a.has('confirmed'), '需要先确认原会话')
    return summary(db.resolve(b, rid, redact(a.s('reason') || '')))
  }
  throw new Failure('UNKNOWN_COMMAND', '请查阅 --help')
}
