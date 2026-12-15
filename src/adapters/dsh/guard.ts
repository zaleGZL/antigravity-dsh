/** Runs inside the pinned sdk-preset process. No model-facing management tools. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomic, check, hash } from '../../core/common.js'
export const name = 'agy-dsh-guard'
export const inject = [
  'tools',
  'permissionPresets',
  'sessionTitle',
  'llm',
  'sessionQuery',
  'workspaceRegistry',
]
export async function apply(ctx: any, config: { work: string }) {
  const file = (name: string) => join(config.work, name)
  const input = JSON.parse(readFileSync(file('control.json'), 'utf8'))
  const allowed = new Set([
    'apply_patch',
    'edit',
    'glob',
    'grep',
    'read',
    'read_image',
    'write',
    'ask_user_question',
  ])
  if (input.permission === 'workspace-write' && process.platform !== 'win32') allowed.add('bash')
  ctx.tools.guard((e: any) => {
    if (e.host || !allowed.has(e.name) || e.arguments?.sandbox_permissions || e.arguments?.run_in_background)
      return '超出本次任务权限'
  })
  ctx.on('tools/result', (e: any, r: any) => {
    if (e.name === 'bash' && e.agent?.session.id === input.sid && !r.isError) {
      const { exitCode, aborted, timedOut, signal, sandbox } = r.value ?? {}
      if (Number.isInteger(exitCode) && !aborted && !timedOut && !signal && !sandbox?.denied)
        atomic(file('exit-' + hash(e.callId)), String(exitCode))
    }
  })
  ctx.on('agent/created', ({ agent }: any) => {
    const session = agent.session
    const permission = ctx.permissionPresets.current(session)
    check(session.id === input.sid && permission === input.permission, '会话或权限不匹配')
    check(
      ctx.tools.getAll(agent).every((t: any) => allowed.has(t.name)),
      '存在未批准的工具',
    )
    if (input.title) ctx.sessionTitle.rename(session, input.title)
    atomic(file('verified.json'), { sid: session.id, permission })
  })
  const providers = ctx.llm.listProviders()
  const models = []
  for (const { id: provider } of providers) {
    if (provider !== 'deepseek-official') continue
    for (const { id } of await ctx.llm.listModels(provider)) {
      const info = await ctx.llm.resolveModelInfo(provider, id)
      models.push({
        provider,
        model: id,
        efforts: info.reasoning?.efforts.map((v: any) => v.id) ?? [],
        images: info.inputModalities?.includes('image') ?? false,
      })
    }
  }
  atomic(file('models.json'), models)
  if (input.parent) {
    if (input.reuse) {
      const child = await ctx.sessionQuery.observeSession(input.sid)
      try {
        check(child.header.isSeeded && child.inheritedEventCount === input.at + 1, '子会话边界不匹配')
      } finally {
        child[Symbol.dispose]()
      }
    } else {
      const o = await ctx.sessionQuery.observeSession(input.parent)
      try {
        const events = await o.data.readEvents(undefined, o.persistedEventCount)
        const last = events.findLast((e: any) => e.type === 'turn/end' && e.data.reason?.kind === 'completed')
        check(last && last.seq === input.at, '分叉边界已变化')
        const child = await o.data.fork(input.sid, { at: last.seq, meta: { agentPreset: 'standard' } })
        try {
          await child.flush()
        } finally {
          await child.close()
        }
        atomic(file('forked.json'), { sid: input.sid, at: last.seq })
      } finally {
        o[Symbol.dispose]()
      }
    }
    const owner = ctx.workspaceRegistry.list().find((p: any) => p.sessionIds.includes(input.parent))
    if (owner) {
      await owner.attachSession(input.sid)
      check(owner.sessionIds.includes(input.sid), '子会话未关联到项目')
    }
    atomic(file('attached.json'), { sid: input.sid })
  }
}
