import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { atomic, check, directory, Failure, hash, home, id, privateDir } from './common.js'

export type Route = { provider: string; model: string; effort?: string }
export type Target = {
  workspace: string
  root: string
  session?: string
  mode: 'delegate' | 'antigravity-only'
  route?: Route
  explicitRoute?: boolean
  title?: string
  alias?: string
}
export type Binding = Target & { conv: string; bid: string; revision: number }
export type State =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting_user'
  | 'stopping'
  | 'unknown'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'interrupted'
export type Progress = {
  events: number
  tools: number
  last_event: string
  last_text?: string
  last_at: number
}
export type Run = {
  rid: string
  bid: string
  request: string
  conv: string
  workspace: string
  root: string
  session?: string
  op: string
  created: number
  updated: number
  state: State
  pid: number
  identity: string
  attempted: boolean
  message?: string
  round: number
  plan?: string
  reason?: string
  stage?: string
  progress?: Progress
  summary?: string
  outcome?: string
  notify?: boolean
  question?: { qid: string; kind: string; detail: string }
  answer?: string
  ended?: number
}
const final = ['done', 'error', 'cancelled', 'interrupted']
export const active = (r: Run) => !final.includes(r.state)
export function identity(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return ''
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync(
            'pwsh',
            ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],
            { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
          )
        : execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
          })
    return out.toString().trim()
  } catch {
    return ''
  }
}
export function conversation(c?: string) {
  check(c && /^conv-[\w-]{1,128}$/.test(c), '需要宿主对话标识 conv-<ID>')
  const host = process.env.AGY_DSH_HOST || 'local'
  return host + ':' + c
}
export function planDigest(b: Binding, file: string) {
  return hash(
    JSON.stringify([b.bid, b.revision, b.workspace, b.mode, b.root, b.session, hash(readFileSync(file))]),
  )
}
export class StateStore {
  db: DatabaseSync
  constructor(public base = home) {
    this.db = new DatabaseSync(join(privateDir(base), 'state.sqlite'))
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS bindings(conv TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(rid TEXT PRIMARY KEY,bid TEXT,req TEXT,body TEXT NOT NULL,UNIQUE(bid,req));
      CREATE TABLE IF NOT EXISTS outbox(token TEXT PRIMARY KEY,bid TEXT,kind TEXT,value TEXT);
      CREATE TABLE IF NOT EXISTS receipts(rid TEXT PRIMARY KEY, sid TEXT,mid TEXT,UNIQUE(sid,mid));
      CREATE TABLE IF NOT EXISTS leases(key TEXT PRIMARY KEY,rid TEXT);
      CREATE TABLE IF NOT EXISTS trees(dir TEXT PRIMARY KEY,repo TEXT,branch TEXT);
    `)
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  one<T>(sql: string, ...args: string[]): T | undefined {
    const row = this.db.prepare(sql).get(...args)
    return row ? JSON.parse(String(row.body)) : undefined
  }
  find(c: string) {
    return this.one<Binding>('SELECT body FROM bindings WHERE conv=?', c)
  }
  binding(c: string, bid?: string, revision?: number) {
    const b = this.find(c)
    check(
      b && (!bid || bid === b.bid) && (revision === undefined || revision === b.revision),
      '当前对话未绑定或配置已变化',
      'STALE_BINDING',
    )
    return b
  }
  list(b?: Binding) {
    const rows = b
      ? this.db.prepare('SELECT body FROM runs WHERE bid=? ORDER BY rowid DESC').all(b.bid)
      : this.db.prepare('SELECT body FROM runs ORDER BY rowid DESC').all()
    return rows.map((r) => JSON.parse(String(r.body)) as Run)
  }
  run(b: Binding, rid: string) {
    const r = this.one<Run>('SELECT body FROM runs WHERE bid=? AND rid=?', b.bid, rid)
    check(r && r.conv === b.conv, '无权访问此运行')
    return r
  }
  snapshot(c: string) {
    this.transaction(() => {
      const b = this.find(c)
      const runs = b
        ? this.list(b)
            .slice(0, 64)
            .map((r) => ({ run_id: r.rid, status: r.state, finished_at: r.ended, outcome: r.outcome }))
        : []
      atomic(join(privateDir(join(this.base, 'views')), hash(c) + '.json'), {
        schema_version: 2,
        active_key: b?.bid,
        runs,
      })
    })
  }
  save(b: Binding) {
    this.db.prepare('INSERT OR REPLACE INTO bindings VALUES(?,?)').run(b.conv, JSON.stringify(b))
  }
  bind(c: string, target: Target | undefined, expect?: number) {
    const result = this.transaction(() => {
      const old = this.find(c)
      check(expect === undefined || (old?.revision ?? 0) === expect, '绑定已变化', 'STALE_BINDING')
      if (old) {
        const live = this.list(old).filter(active)
        if (target?.mode === 'antigravity-only' && live.every((r) => r.state === 'queued' && !r.attempted)) {
          for (const r of live) this.saveRun({ ...r, state: 'cancelled', ended: Date.now() })
        } else check(!live.length, '有未结或送达未知的运行，请先停止或核对', 'BUSY')
        this.db.prepare('DELETE FROM outbox WHERE bid=?').run(old.bid)
        this.db.prepare('DELETE FROM bindings WHERE conv=?').run(c)
      }
      if (!target) return
      const b: Binding = {
        ...target,
        conv: c,
        bid: id(),
        revision: (old?.revision ?? 0) + 1,
        workspace: directory(target.workspace),
      }
      if (b.mode === 'antigravity-only') {
        delete b.route
        delete b.explicitRoute
      }
      this.save(b)
      const receipt = id()
      this.db.prepare('INSERT INTO outbox VALUES(?,?,?,?)').run(receipt, b.bid, 'bind', '')
      return { binding: b, receipt }
    })
    this.snapshot(c)
    return result
  }
  approve(b: Binding, file: string) {
    const token = id()
    this.db.prepare('INSERT INTO outbox VALUES(?,?,?,?)').run(token, b.bid, 'plan', planDigest(b, file))
    return token
  }
  consume(b: Binding, receipt: string, kind = 'bind', value = '') {
    const result = this.db
      .prepare('DELETE FROM outbox WHERE bid=? AND token=? AND kind=? AND value=?')
      .run(b.bid, receipt, kind, value)
    check(result.changes === 1, '回执无效、过期或已使用', 'INVALID_RECEIPT')
  }
  register(
    b: Binding,
    request: string,
    op: string,
    opts: { plan?: string; approval?: string; retry?: string; session?: string; workspace?: string } = {},
  ) {
    return this.transaction(() => {
      const current = this.binding(b.conv, b.bid, b.revision)
      if (current.mode !== 'delegate') throw new Failure('AGY_ONLY', '仅用 Antigravity，禁止启动 DSH', 5)
      const prior = this.one<Run>('SELECT body FROM runs WHERE bid=? AND req=?', b.bid, request)
      if (prior) return { run: prior, fresh: false }
      check(request && request.length <= 200, '必须提供稳定的请求标识')
      let round = 0,
        plan: string | undefined
      if (opts.retry) {
        const old = this.run(b, opts.retry)
        check(
          !active(old) &&
            old.outcome !== 'completed' &&
            old.session &&
            old.session === opts.session &&
            op === 'resume' &&
            old.workspace === b.workspace,
          '返修必须沿用未通过的原会话和目录',
        )
        check(this.list(b)[0]?.rid === old.rid && old.round < 3, '最多三轮返修，须使用最新结果')
        round = old.round + 1
        plan = old.plan
        if (plan) check(opts.plan && hash(readFileSync(opts.plan)) === plan, '返修方案范围变化，请重新批准')
      } else if (opts.plan) {
        this.consume(b, opts.approval || '', 'plan', planDigest(b, opts.plan))
        plan = hash(readFileSync(opts.plan))
      }
      const run: Run = {
        rid: id(),
        bid: b.bid,
        conv: b.conv,
        request,
        workspace: opts.workspace ?? b.workspace,
        root: b.root,
        session: opts.session,
        op,
        state: 'queued',
        pid: process.pid,
        identity: identity(process.pid),
        created: Date.now(),
        updated: Date.now(),
        attempted: false,
        round,
        plan,
      }
      this.db.prepare('INSERT INTO runs VALUES(?,?,?,?)').run(run.rid, b.bid, request, JSON.stringify(run))
      return { run, fresh: true }
    })
  }
  saveRun(r: Run) {
    this.db.prepare('UPDATE runs SET body=? WHERE rid=?').run(JSON.stringify(r), r.rid)
    if (!active(r)) this.release(r.rid)
    return r
  }
  update(b: Binding, rid: string, patch: Partial<Run>) {
    return this.transaction(() => {
      const r = this.run(b, rid)
      if (
        !active(r) ||
        r.state === 'unknown' ||
        (r.state === 'stopping' &&
          patch.state &&
          !['done', 'error', 'unknown', 'cancelled', 'interrupted'].includes(patch.state))
      )
        return r
      const next = { ...r, ...patch, updated: Date.now() }
      if (patch.state === 'starting') check(r.state === 'queued', '非法的运行状态变化')
      if (next.state === 'running')
        check(['starting', 'running', 'waiting_user'].includes(r.state), '必须先取得写权')
      if (!active(next)) next.ended = Date.now()
      if (patch.message)
        this.db
          .prepare('INSERT OR REPLACE INTO receipts VALUES(?,?,?)')
          .run(rid, hash(next.root) + '/' + next.session, patch.message)
      return this.saveRun(next)
    })
  }
  attach(b: Binding, rid: string, sid: string, workspace = b.workspace) {
    return this.transaction(() => {
      const r = this.run(b, rid)
      check(active(r) && r.op !== 'review' && r.session === sid, '会话归属冲突')
      const cur = this.binding(b.conv, b.bid)
      if (cur.session !== sid || cur.workspace !== workspace) {
        cur.session = sid
        cur.workspace = workspace
        cur.revision++
        this.save(cur)
      }
      return cur
    })
  }
  fallback(b: Binding, rid: string, sid: string, stage: string, restoreSession?: string | null) {
    return this.transaction(() => {
      const r = this.run(b, rid)
      if (r.state === 'stopping' || r.state === 'cancelled') throw new Failure('CANCELLED', '用户取消', 130)
      check(r.state === 'starting' || r.state === 'running', '当前状态无法回退模型')
      const cur = this.binding(b.conv, b.bid)
      if (r.session && r.session !== sid) {
        this.db.prepare('DELETE FROM leases WHERE rid=? AND key=?').run(rid, 'sid:' + r.root + '/' + r.session)
        this.db.prepare('INSERT OR IGNORE INTO leases VALUES(?,?)').run('sid:' + r.root + '/' + sid, rid)
        if (restoreSession !== undefined && cur.session === r.session) {
          if (restoreSession === null) delete cur.session
          else cur.session = restoreSession
          cur.revision++
          this.save(cur)
        }
      }
      this.db.prepare('DELETE FROM receipts WHERE rid=?').run(rid)
      this.saveRun({
        ...r,
        session: sid,
        state: 'starting',
        attempted: false,
        message: undefined,
        stage,
        updated: Date.now(),
      })
      return cur
    })
  }
  acquire(b: Binding, rid: string) {
    return this.transaction(() => {
      this.binding(b.conv, b.bid)
      const r = this.run(b, rid)
      check(r.state === 'queued' && !r.attempted, '运行已撤销')
      let st = directory(r.workspace)
      try {
        st = directory(
          execFileSync('git', ['rev-parse', '--show-toplevel'], {
            cwd: st,
            encoding: 'utf8',
            timeout: 3000,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim(),
        )
      } catch {
        /* Non-Git tasks still use their canonical directory. */
      }
      const keys = r.op === 'review' ? [] : ['dir:' + st]
      if (r.session) keys.push('sid:' + r.root + '/' + r.session)
      for (const k of keys) {
        if (!this.db.prepare('INSERT OR IGNORE INTO leases VALUES(?,?)').run(k, rid).changes) {
          this.release(rid)
          return false
        }
      }
      this.saveRun({ ...r, state: 'starting', updated: Date.now() })
      return true
    })
  }
  release(rid: string) {
    this.db.prepare('DELETE FROM leases WHERE rid=?').run(rid)
  }
  wait(b: Binding, rid: string) {
    this.transaction(() => {
      const r = this.run(b, rid)
      check(!r.attempted && r.state === 'starting', '投递状态已变化')
      this.release(rid)
      this.saveRun({ ...r, state: 'queued', stage: '等待写权', updated: Date.now() })
    })
  }
  stop(b: Binding, rid: string) {
    return this.transaction(() => {
      const r = this.run(b, rid)
      if (!active(r) || r.state === 'unknown' || r.state === 'stopping') return r
      return this.saveRun(
        r.state === 'queued'
          ? { ...r, state: 'cancelled', ended: Date.now() }
          : { ...r, state: 'stopping', updated: Date.now() },
      )
    })
  }
  recover(b: Binding, now = Date.now(), inspect = identity) {
    for (const r of this.list(b).filter(active)) {
      if (r.state === 'unknown' || now - r.updated < 15000) continue
      const actual = inspect(r.pid)
      if (actual && actual === r.identity) continue
      this.transaction(() => {
        const cur = this.run(b, r.rid)
        if (cur.updated !== r.updated || !active(cur)) return
        const uncertain = (!actual && existsProcess(r.pid)) || (cur.attempted && !cur.message)
        this.saveRun({
          ...cur,
          state: uncertain ? 'unknown' : 'interrupted',
          ended: uncertain ? undefined : now,
        })
      })
    }
  }
  resolve(b: Binding, rid: string, note: string) {
    return this.transaction(() => {
      const r = this.run(b, rid)
      check(r.state === 'unknown' && note.trim(), '请先核对原会话并记录核对结论')
      return this.saveRun({ ...r, state: 'interrupted', ended: Date.now(), reason: note.slice(0, 300) })
    })
  }
}
function existsProcess(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
export function notify(store: StateStore, b: Binding, now = Date.now()) {
  return store.transaction(() => {
    const r = store.list(b).find((r) => !r.notify && r.ended && now >= r.ended && now - r.ended <= 300000)
    if (!r) return {}
    store.saveRun({ ...r, notify: true })
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `DSH 运行 ${r.rid} 已结束（${r.outcome ?? r.state}），请核对本轮报告。`,
          },
        },
      ],
    }
  })
}
