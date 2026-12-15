import { redact } from '../../core/common.js'
import { textBlocks } from './history.js'
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client'

export type Evidence = {
  tool: string
  command?: string
  ok?: boolean
  exit?: number
  denied?: boolean
  reason?: string
}
export type PublicEvent = { kind: string; text: string; seq: number; session: string; time: number }
function toolLabel(name: string, rawArgs: unknown) {
  if (typeof rawArgs !== 'string') return name
  try {
    const parsed = JSON.parse(rawArgs)
    if (name === 'web_search' && Array.isArray(parsed.queries))
      return 'web_search ' + redact(parsed.queries.join(' | ')).slice(0, 200)
    if (name === 'web_fetch' && typeof parsed.url === 'string')
      return 'web_fetch ' + redact(parsed.url).slice(0, 200)
    const target = parsed.file_path ?? parsed.path
    if (typeof target === 'string') return name + ' ' + redact(target).slice(0, 200)
  } catch {}
  return name
}
function failureReason(text: string) {
  const trimmed = text.trim()
  if (!trimmed) return '缺少成功证据'
  const errIdx = trimmed.indexOf('[stderr]')
  if (errIdx >= 0) {
    const errPart = trimmed.slice(errIdx)
    return errPart.length <= 250 ? errPart : errPart.slice(0, 80) + ' … ' + errPart.slice(-165)
  }
  if (trimmed.length <= 250) return trimmed
  return '…' + trimmed.slice(-249)
}
export class Timeline {
  seen = new Set<string>()
  children = new Set<string>()
  tools = new Map<string, Evidence>()
  received = false
  turn?: number
  end?: string
  summary = ''
  tokens = 0
  samples = 0
  missing = false
  constructor(
    public sid: string,
    public message: string,
    public emit: (e: PublicEvent) => void,
    public exitCode?: (call: string) => number | undefined,
    public isDenied?: (call: string) => boolean,
  ) {}
  accept({ method, params: p }: HarnessNotification) {
    if (!this.received && method !== 'session.event') return
    if (method === 'subagent.started') this.children.add(String(p.childSessionId))
    if (method === 'subagent.finished') this.children.delete(String(p.childSessionId))
    if (method !== 'session.event' || !p.event) return
    const { type, seq, time, data: d } = p.event as any
    const sid = String(p.sessionId),
      root = sid === this.sid
    if (
      !this.received &&
      root &&
      type === 'agent/inbox/spliced' &&
      d.inserted.some((m: any) => m.id === this.message)
    )
      this.received = true
    if (!this.received || this.seen.has(sid + ':' + seq)) return
    this.seen.add(sid + ':' + seq)
    const emit = (kind: string, text: string) =>
      this.emit({ seq, time, session: sid, kind, text: redact(text).slice(0, 4000) })
    if (root && type === 'turn/start') {
      this.turn = d.turn
      this.end = undefined
      this.summary = ''
      emit('turn', '执行中')
    }
    if (root && this.turn === undefined) return
    if (d.turn !== undefined && root && d.turn !== this.turn) return
    if (type === 'tool/call') {
      const tool: Evidence = { tool: d.name }
      if (['bash', 'pwsh'].includes(d.name)) {
        try {
          tool.command = redact(JSON.parse(d.arguments).command).slice(0, 600)
        } catch {
          tool.command = '[命令不可解析]'
        }
      }
      this.tools.set(sid + ':' + d.callId, tool)
      emit('tool', tool.command || toolLabel(d.name, d.arguments))
    }
    if (type === 'tool/result') {
      const m = d.message
      const evidence = this.tools.get(sid + ':' + m.toolCallId)
      if (!evidence) return
      const text = textBlocks(m.content)
      if (evidence.command) {
        const code =
          this.exitCode?.(m.toolCallId) ??
          d.result?.exitCode ??
          m.metadata?.exitCode ??
          d.exitCode ??
          text.match(/\[exit code: (-?\d+)\]/)?.[1]
        if (code != null) evidence.exit = Number(code)
      }
      const deniedByGuard = this.isDenied?.(m.toolCallId) === true
      const deniedByText =
        !!m.isError &&
        /超出本次任务权限|permission|sandbox|denied|rejected|read-only|not allowed|forbidden/i.test(text)
      if (deniedByGuard || deniedByText) evidence.denied = true
      evidence.ok = !evidence.denied && !m.isError && (!evidence.command || evidence.exit === 0)
      if (!evidence.ok) evidence.reason = failureReason(text)
      emit('result', evidence.tool + (evidence.ok ? ' 成功' : ' 受阻 ') + (evidence.reason || ''))
    }
    if (type === 'assistant/message') {
      if (Number.isSafeInteger(d.usage?.totalTokens)) {
        this.tokens += d.usage.totalTokens
        this.samples++
      } else this.missing = true
      const text = textBlocks(d.message.content)
      if (text) {
        if (root) this.summary = text
        emit('assistant', text)
      }
    }
    if (type.includes('retry')) this.missing = true
    if (type === 'turn/end' && root && d.turn === this.turn) {
      this.end = d.reason.kind
      emit('end', this.end || '未知')
    }
  }
  result() {
    return {
      verified: this.received && !!this.end && !this.children.size,
      reason: this.end,
      usage: { tokens: this.samples ? this.tokens : null, incomplete: !this.samples || this.missing },
      summary: this.summary,
      tools: [...this.tools.values()],
    }
  }
}
