import { join, resolve } from 'node:path'
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  statSync,
} from 'node:fs'
import type { HarnessClient, HarnessNotification } from '@deepseek-ai/dsh-sdk-client'
import { atomic, check, hash, directory, Failure, id, privateDir, redact, sleep } from './common.js'
import { active, type Binding, type StateStore, type Run } from './state.js'
import { checkPending, risk, waitForLease } from './workflow.js'
import {
  fallbackDefaultRoute,
  isSameRoute,
  localOptions,
  modelSettings,
  preferredDefaultRoute,
} from '../adapters/dsh/models.js'
import { choose, input, acceptsImages, prependGlobalPrompt, type Model } from '../adapters/dsh/input.js'
import { launch } from '../adapters/dsh/launch.js'
import { selectSession } from '../adapters/dsh/history.js'
import { forward } from '../adapters/dsh/owner.js'
import { Timeline } from '../adapters/dsh/events.js'
import { changes, createTree, diff, snapshot } from '../git/workspace.js'
import { contract, grade } from '../reports/report.js'
import type { Args } from '../cli/args.js'

export function summary(r: Run) {
  const code =
    r.state === 'cancelled'
      ? 130
      : r.reason === 'HINT_THREAD_LOCKED'
        ? 4
        : r.state === 'done' && r.outcome === 'completed'
          ? 0
          : active(r) && r.state !== 'unknown'
            ? 0
            : 1
  return {
    run_id: r.rid,
    session_id: r.session,
    state: r.state,
    outcome: r.outcome,
    delivery: r.message ? '已送达' : r.attempted ? '待核对' : '未投递',
    retryable: !r.attempted && !active(r),
    stage: r.stage,
    ...(r.progress ? { progress: r.progress } : {}),
    summary: r.summary,
    reason: r.reason,
    question: r.question,
    elapsed_ms: (r.ended ?? Date.now()) - r.created,
    exit: code,
  }
}
export function answer(db: StateStore, b: Binding, rid: string, qid: string, value: string) {
  return db.transaction(() => {
    const r = db.run(b, rid)
    check(
      r.state === 'waiting_user' && r.question?.qid === qid && r.answer === undefined,
      '问题不存在或已失效',
    )
    db.saveRun({ ...r, answer: value })
    return { ok: true }
  })
}
export async function ask(
  db: StateStore,
  b: Binding,
  rid: string,
  kind: string,
  detail: string,
  signal?: AbortSignal,
  timeout = 120000,
) {
  const qid = id(),
    deadline = Date.now() + timeout
  const current = db.run(b, rid)
  if (current.state !== 'running' || current.question) return
  db.update(b, rid, { state: 'waiting_user', question: { qid, kind, detail: redact(detail).slice(0, 2400) } })
  try {
    while (Date.now() < deadline && !signal?.aborted) {
      const r = db.run(b, rid)
      if (r.state !== 'waiting_user' || r.question?.qid !== qid) return
      if (r.answer !== undefined) return r.answer
      await sleep(200)
    }
  } finally {
    db.update(b, rid, { state: 'running', question: undefined, answer: undefined })
  }
}
export function prune(db: StateStore, days = 30, max = 256 * 1024 * 1024) {
  let used = 0
  for (const r of db.list()) {
    const dir = join(db.base, 'runs', r.rid)
    if (active(r) || !existsSync(dir) || !r.ended) continue
    used += readdirSync(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0)
    if (Date.now() - r.ended > days * 86400000 || used > max) rmSync(dir, { recursive: true, force: true })
  }
}
export async function run(db: StateStore, b: Binding, a: Args) {
  if (b.mode !== 'delegate') throw new Failure('AGY_ONLY', '仅用 Antigravity，禁止启动 DSH', 5)
  const op = a.cmd,
    review = op === 'review',
    fork = op === 'fork',
    resume = op === 'resume'
  const request = a.s('request-id')
  check(!a.has('no-tests') || !a.s('check'), '--no-tests 与 --check 互斥')
  check(request, '请提供 --request-id')
  const previous = db.list(b).find((r) => r.request === request)
  if (previous) return summary(previous)
  check(!a.target || directory(a.target) === b.workspace, '工作区与绑定不符')
  check(!a.has('worktree') || (op === 'execute' && !b.session), '只有新任务可以创建工作树')
  check(!a.has('queue-on-lock') || !a.has('no-queue-on-lock'), '等待参数互斥')
  check(!a.has('quit-app-on-lock') || a.has('confirm-quit'), '需要本次明确确认才能请求退出')
  check((!a.s('base') && !a.has('adversarial')) || review, '仅审查支持比较基准与对抗模式')
  check(resume || fork || (!a.s('session') && !a.has('last')), '指定会话请使用 resume 或 fork')
  check(op !== 'execute' || !b.session, '已绑定原生会话，请用 resume 或重选新建')
  const output = a.s('output') && resolve(a.s('output')!)
  const schema = contract(a)
  const history = resume || fork ? await selectSession(b, a.s('session'), a.has('last'), output) : undefined
  check(!history?.pending || fork, '原会话有未处理的输入或轮次，请先核对')
  check(!fork || (history && history.at >= 0), '没有可供分叉的完整轮次')
  const explicitArg = !!(a.s('provider') || a.s('model') || a.s('effort'))
  const explicitRoute = explicitArg || !!b.explicitRoute
  const settings = modelSettings(b.root)
  const available = await localOptions(b.root, settings)
  const baseRoute =
    !explicitRoute && isSameRoute(b.route, preferredDefaultRoute)
      ? available.defaultRoute
      : (b.route ?? history?.route)
  let route = choose(a, baseRoute, available.models, available.defaultRoute)
  const canFallback =
    !explicitRoute &&
    isSameRoute(route, preferredDefaultRoute) &&
    available.models.some(
      (m) => m.provider === fallbackDefaultRoute.provider && m.model === fallbackDefaultRoute.model,
    )
  let fellBack = false
  const initialBindingSession = b.session ?? null
  const body = input(a, route, available.models)
  const plan = a.s('plan')
  if (!review && risk(body.text, a.s('risk'))) check(plan, '需要先提交方案并取得批准', 'PLAN_REQUIRED')
  const reuse = a.s('reuse-run')
  let sid = resume ? history!.id : 'session-' + id(),
    at = history?.at
  if (reuse) {
    const previous = db.run(b, reuse)
    check(fork && previous.op === 'fork' && !previous.attempted && !active(previous), '只能重试未投递的分叉')
    const control = join(db.base, 'runs', previous.rid)
    const proof = JSON.parse(readFileSync(join(control, 'forked.json'), 'utf8'))
    const old = JSON.parse(readFileSync(join(control, 'control.json'), 'utf8'))
    check(
      proof.sid === previous.session && old.parent === history?.id && old.at === proof.at,
      '没有可复用的分叉证据',
    )
    sid = proof.sid
    at = proof.at
  }
  const { run: r, fresh } = db.register(b, request, op, {
    plan,
    approval: a.s('approval'),
    retry: a.s('retry-of'),
    session: sid,
  })
  if (!fresh) return summary(r)
  const rid = r.rid,
    work = privateDir(join(db.base, 'runs', rid))
  const file = (name: string) => join(work, name)
  const read = (name: string) => JSON.parse(readFileSync(file(name), 'utf8'))
  const update = (patch: Partial<Run>) => db.update(b, rid, patch)
  const until = Date.now() + (a.has('no-queue-on-lock') ? 0 : a.num('timeout', 600, 86400) * 1000)
  let client: HarnessClient | undefined,
    dir = b.workspace,
    closing = false,
    completed = false,
    eventCount = 0,
    toolCount = 0,
    dirty = false,
    lastFlush = 0,
    liveStage: string | undefined,
    liveProgress: Run['progress']
  const preview = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 120)
  const stageFor = (e: import('../adapters/dsh/events.js').PublicEvent, tools: number) => {
    if (e.kind === 'turn') return '执行中'
    if (e.kind === 'tool') return `工具 #${tools}: ${preview(e.text).slice(0, 80)}`
    if (e.kind === 'result') return `工具 #${tools} ${preview(e.text).slice(0, 80)}`
    if (e.kind === 'assistant') return '生成回复'
    if (e.kind === 'end') return '轮次已结束'
    return e.kind
  }
  const flushProgress = (force = false) => {
    if (!dirty || (!force && Date.now() - lastFlush < 500)) return
    dirty = false
    lastFlush = Date.now()
    update({ ...(liveStage ? { stage: liveStage } : {}), ...(liveProgress ? { progress: liveProgress } : {}) })
  }
  const stop = () => {
    if (!completed) {
      closing = true
      db.stop(b, rid)
      void client?.close()
    }
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const timer = setInterval(() => {
    const cur = db.run(b, rid)
    if (cur.state === 'stopping' || cur.state === 'cancelled') stop()
    else if (dirty) flushProgress(true)
    else if (Date.now() - cur.updated > 3000) update({})
  }, 300)
  try {
    if (a.has('worktree')) {
      dir = createTree(db, b.workspace)
      update({ workspace: dir })
    }
    let baseline: ReturnType<typeof snapshot>
    const scope = review ? diff(dir, undefined, false, a.s('base')) : undefined
    const instructions = review
      ? readFileSync(
          new URL(
            '../../skills/dsh/resources/' + (a.has('adversarial') ? 'adversarial' : 'review') + '.md',
            import.meta.url,
          ),
          'utf8',
        ) +
        '\n' +
        JSON.stringify(scope) +
        '\n'
      : ''
    const prompt = prependGlobalPrompt(instructions + body.text + (schema?.prompt ?? ''))
    const permission = review ? 'read-only' : 'workspace-write'
    check(!review || process.platform !== 'win32', '此平台尚未验证只读边界')
    const writeControl = (reuseFork = !!reuse, skipFork = false) =>
      atomic(file('control.json'), {
        permission,
        sid,
        title: !review && !resume ? b.title : undefined,
        parent: fork && !skipFork ? history!.id : undefined,
        at,
        reuse: reuseFork,
      })
    writeControl()
    for (;;) {
      await waitForLease(db, b, rid, until)
      try {
        checkPending(db, b, rid)
        if (plan) check(hash(readFileSync(plan)) === r.plan, '批准后方案已变化', 'PLAN_REQUIRED')
        baseline = snapshot(dir)
        const emit = (e: import('../adapters/dsh/events.js').PublicEvent) => {
          appendFileSync(file('events.jsonl'), JSON.stringify(e) + '\n', { mode: 0o600 })
          eventCount++
          if (e.kind === 'tool') toolCount++
          liveStage = stageFor(e, toolCount)
          liveProgress = {
            events: eventCount,
            tools: toolCount,
            last_event: e.kind,
            last_text: preview(e.text),
            last_at: e.time || Date.now(),
          }
          dirty = true
          flushProgress()
          if (a.has('verbose')) console.error(e.kind, e.text)
        }
        let result =
          resume && (a.has('owner') || a.has('quit-app-on-lock'))
            ? await forward(db, b, rid, route, body.blocks(prompt), emit, a.has('quit-app-on-lock'))
            : undefined
        if (!result) {
          const tryFallback = async (attemptSent: boolean) => {
            if (!canFallback || fellBack || closing) return false
            const cur = db.run(b, rid)
            if (cur.state === 'stopping' || cur.state === 'cancelled') return false
            if (changes(baseline, snapshot(dir)).length > 0) return false
            fellBack = true
            await client?.close()
            client = undefined
            route = { ...fallbackDefaultRoute }
            rmSync(file('verified.json'), { force: true })
            if (!resume && !fork) {
              sid = 'session-' + id()
              writeControl(false, false)
            } else if (fork) {
              if (!attemptSent && existsSync(file('attached.json'))) {
                writeControl(false, true)
              } else if (!attemptSent && existsSync(file('forked.json'))) {
                writeControl(true, false)
              } else {
                sid = 'session-' + id()
                rmSync(file('forked.json'), { force: true })
                rmSync(file('attached.json'), { force: true })
                writeControl(false, false)
              }
            } else {
              writeControl(false, false)
            }
            b = db.fallback(
              b,
              rid,
              sid,
              '默认模型不可用，正在切换 deepseek-flash (max)',
              initialBindingSession,
            )
            emit({
              seq: 0,
              time: Date.now(),
              session: sid,
              kind: 'turn',
              text: '默认模型 openai / ds-flash-max 不可用，已切换为 deepseek-official / deepseek-flash (max)',
            })
            return true
          }
          for (;;) {
            let attemptSent = false
            const startToolCount = toolCount
            try {
              client = launch(dir, b.root, work, review, process.env, {
                provider: route.provider,
                settings,
                onUserQuestion: async (q, { signal }) => {
                  if (q.sessionId !== sid) return { cancelled: true }
                  const answer = await ask(db, b, rid, '问题', JSON.stringify(q.questions), signal)
                  if (!answer || signal.aborted) return { cancelled: true }
                  try {
                    const parsed = JSON.parse(answer)
                    if (Array.isArray(parsed.answers)) return parsed
                  } catch {}
                  return q.questions.length === 1
                    ? { answers: [{ id: q.questions[0].id, selected: [], custom: answer }] }
                    : { cancelled: true }
                },
              })
              client.start()
              client.onRequest(async (method, p) => {
                if (method !== 'approval/request' || review || p.sessionId !== sid || !p.callId || !p.reason)
                  return { outcome: 'rejected' }
                const choice = await ask(
                  db,
                  b,
                  rid,
                  '审批',
                  JSON.stringify({ tool: p.toolName, reason: p.reason, call: p.callId }),
                )
                return { outcome: choice === 'allow' ? 'allowed-once' : 'rejected' }
              })
              await client.initialize({
                cwd: dir,
                provider: route.provider,
                model: route.model,
                reasoningEffort: route.effort as any,
                approvalRequests: true,
                capabilities: { userQuestions: true },
              })
              const models: Model[] = read('models.json')
              choose(a, route, models)
              check(!body.images.length || acceptsImages(models, route), '实际路由不接受图片')
              const sub = client.subscribeSessionTree(sid)
              if (fork)
                check(
                  existsSync(file('attached.json')) && read('attached.json').sid === sid,
                  '分叉未完成，若已生成子会话请用 --reuse-run 核对关联',
                )
              if (resume || fork) await client.resumeSession(sid, { permissionMode: permission })
              check(directory(await client.getWorkingDirectory(sid)) === dir, '实际目录已改变')
              const verified = read('verified.json')
              check(verified.sid === sid && verified.permission === permission, '无法核实权限')
              if (!resume && b.title && !review) {
                const { catalog } = await import('../adapters/dsh/history.js')
                const titles = await catalog(b.root)
                const native = titles.sessions.find((s) => s.id === sid)
                if (b.title) check(native?.title === b.title.trim(), '标题未通过原生回读')
              }
              checkPending(db, b, rid)
              if (plan) check(hash(readFileSync(plan)) === r.plan, '批准后方案已变化', 'PLAN_REQUIRED')
              const sending = update({ attempted: true, stage: '等待收件回执' })
              check(sending.state === 'starting', '任务已停止')
              attemptSent = true
              const message = await client.prompt(sid, body.blocks(prompt))
              update({ message, state: 'running', stage: '已送达' })
              if (!review) b = db.attach(b, rid, sid, dir)
              const timeline = new Timeline(
                sid,
                message,
                emit,
                (call) => {
                  const p = file('exit-' + hash(call))
                  return existsSync(p) ? Number(readFileSync(p, 'utf8')) : undefined
                },
                (call) => existsSync(file('denied-' + hash(call))),
              )
              const drain = () => {
                let v: HarnessNotification | undefined
                while ((v = sub.tryNext())) timeline.accept(v)
              }
              const poll = setInterval(drain, 100)
              try {
                await client.request(
                  'session/wait',
                  { sessionId: sid },
                  a.num('timeout-ms', 3600000, 86400000),
                )
                drain()
                completed = timeline.result().verified
              } finally {
                clearInterval(poll)
                sub.close()
              }
              await client.close()
              client = undefined
              const attempt = timeline.result()
              const unavailable =
                !attempt.verified ||
                attempt.reason === 'error' ||
                (!attempt.summary.trim() && attempt.reason !== 'completed')
              if (
                unavailable &&
                attempt.tools.length === 0 &&
                !attempt.summary.trim() &&
                (await tryFallback(attemptSent))
              ) {
                completed = false
                continue
              }
              result = attempt
              break
            } catch (e) {
              await client?.close()
              client = undefined
              const locked =
                !closing &&
                !attemptSent &&
                resume &&
                /already owned by an active write handle|session.*locked/i.test(String(e))
              if (!locked && toolCount === startToolCount && (await tryFallback(attemptSent))) {
                completed = false
                continue
              }
              throw e
            }
          }
        } else {
          completed = result.verified
        }
        if (!result.verified) throw new Failure('INCOMPLETE', '轮次或收件证据不完整', 1)
        const after = snapshot(dir),
          files = changes(baseline, after)
        const gradeResult = grade(
          result,
          schema,
          a.s('check'),
          !review && !a.has('no-tests') && files.some((f) => f.changed),
          review,
        )
        const report = {
          run_id: rid,
          session_id: sid,
          workspace: dir,
          route,
          ...(fellBack ? { fallback_from: preferredDefaultRoute } : {}),
          elapsed_ms: Date.now() - r.created,
          ...result,
          ...gradeResult,
          files,
          warning: after.warning,
        }
        atomic(file('last_message.md'), result.summary)
        atomic(file('session_id'), sid)
        atomic(file('git.json'), { baseline, after, files })
        atomic(file('report.json'), report)
        atomic(file('run.log'), JSON.stringify({ run_id: rid, status: report.status, usage: result.usage }))
        if (output) {
          if (review) writeFileSync(output, result.summary, { flag: 'wx', mode: 0o600 })
          else atomic(output, result.summary)
          atomic(output + '.session_id', sid)
        }
        const done = update({
          state: gradeResult.status === 'completed' ? 'done' : 'error',
          stage: '已结束',
          outcome: report.status,
          ...(liveProgress ? { progress: liveProgress } : {}),
          summary: result.summary.slice(0, 700),
        })
        return {
          ...summary(done),
          report: file('report.json'),
          issues: report.issues,
          usage: report.usage,
          files,
        }
      } catch (e) {
        await client?.close()
        if (
          !closing &&
          !db.run(b, rid).attempted &&
          resume &&
          /already owned by an active write handle|session.*locked/i.test(String(e))
        ) {
          db.wait(b, rid)
          if (Date.now() >= until)
            throw new Failure('HINT_THREAD_LOCKED', '会话被占用，请释放写权、重试或明确分叉', 4)
          await sleep(Math.min(1000, until - Date.now()))
          continue
        }
        throw e
      }
    }
  } catch (e) {
    const cur = db.run(b, rid)
    const cancelled =
      (e instanceof Failure && e.exit === 130) ||
      closing ||
      cur.state === 'stopping' ||
      cur.state === 'cancelled'
    const unknown = cur.state === 'unknown' || (cur.attempted && !cur.message)
    const error = redact(e instanceof Error ? e.message : String(e)).slice(0, 500)
    const reason = e instanceof Failure ? e.code : cancelled ? 'CANCELLED' : 'EXECUTION_ERROR'
    const final = update({
      state: unknown
        ? 'unknown'
        : cancelled
          ? 'cancelled'
          : cur.attempted && !completed
            ? 'interrupted'
            : 'error',
      reason,
      outcome: 'blocked',
      ...(liveProgress ? { progress: liveProgress } : {}),
      stage: unknown ? '请核对原会话' : '已结束',
    })
    atomic(file('run.log'), { reason, error })
    const reuseRun = fork && !cur.attempted && existsSync(file('forked.json')) ? rid : undefined
    return {
      ...summary(final),
      reuseRun,
      error,
      code: reason,
      exit: unknown ? 1 : cancelled ? 130 : e instanceof Failure ? e.exit : 1,
    }
  } finally {
    clearInterval(timer)
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    await client?.close()
    rmSync(file('launch.patch.yml'), { force: true })
    db.snapshot(b.conv)
    prune(db)
  }
}
