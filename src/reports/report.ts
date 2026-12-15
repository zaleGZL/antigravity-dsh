import { Ajv } from 'ajv'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { check } from '../core/common.js'
import type { Args } from '../cli/args.js'
import type { Evidence, Timeline } from '../adapters/dsh/events.js'
const TEST_CMD = /\b(test|typecheck|lint|check|build|pytest|vitest|tsc|verify)\b/
const MUTATION_TOOLS = new Set(['write', 'edit', 'apply_patch'])
function isRecovered(tools: Evidence[], index: number, expected?: string, review = false) {
  if (review) return false
  const t = tools[index]
  if (t.ok !== false || t.denied) return false
  const later = tools.slice(index + 1)
  if (!later.length) return false
  if (MUTATION_TOOLS.has(t.tool)) return later.some((u) => u.ok === true && MUTATION_TOOLS.has(u.tool))
  if (t.command) {
    if (expected && t.command === expected) return later.some((u) => u.ok === true && u.command === expected)
    if (TEST_CMD.test(t.command))
      return later.some((u) => u.ok === true && !!u.command && TEST_CMD.test(u.command))
  }
  return later.some((u) => u.ok === true)
}
export function contract(a: Args) {
  const custom = a.s('schema'),
    built = a.has('structured')
  check(!(custom && built), '--schema 和 --structured 互斥')
  check(!a.has('require-schema'), '当前入口不支持生成期强约束', 'UNSUPPORTED_SCHEMA')
  if (a.cmd === 'review' && a.s('output')) check(!existsSync(a.s('output')!), '审查报告已存在')
  if (!custom && !built) return
  check(['execute', 'review'].includes(a.cmd), '此操作不支持结构化输出')
  const src = custom || new URL('../../skills/dsh/resources/report.schema.json', import.meta.url)
  check(statSync(src).size <= 65536, 'schema 过大')
  const schema = JSON.parse(readFileSync(src, 'utf8'), (k, v) => {
    if (k === '$ref' || k === '$dynamicRef' || k === '$recursiveRef')
      check(typeof v === 'string' && v.startsWith('#'), '禁止远程引用')
    return v
  })
  const validate = new Ajv({ strict: true, ownProperties: true }).compile(schema)
  return { prompt: '\n只返回一份 JSON 文档，满足以下 schema。\n' + JSON.stringify(schema), validate }
}
export function grade(
  e: ReturnType<Timeline['result']>,
  schema: ReturnType<typeof contract>,
  expected?: string,
  requireTest = false,
  review = false,
) {
  const issues: string[] = []
  const failures = e.tools.filter((t, i) => t.ok !== true && !isRecovered(e.tools, i, expected, review))
  const recovered = e.tools.filter((t, i) => t.ok !== true && isRecovered(e.tools, i, expected, review))
  const commands = e.tools.filter((t) => t.command)
  let status = 'completed',
    structured: unknown
  if (!e.verified || e.reason !== 'completed' || !e.summary.trim()) {
    status = 'failed'
    issues.push('缺少本次完整终态或公开回复')
  }
  if (schema) {
    try {
      structured = JSON.parse(e.summary)
      check(schema.validate(structured), '不符合 schema')
      const claimed = (structured as any)?.status
      if (status === 'completed' && ['partial', 'blocked', 'failed'].includes(claimed)) status = claimed
    } catch {
      status = 'failed'
      issues.push('生成后校验失败')
      structured = undefined
    }
  }
  if (failures.length) {
    if (status !== 'failed') status = 'blocked'
    issues.push(...failures.map((t) => t.tool + ' ' + (t.reason || '缺少工具结果')))
  }
  if (
    (requireTest || expected) &&
    !commands.some((c) => c.ok && (expected ? c.command === expected : TEST_CMD.test(c.command!)))
  ) {
    if (status === 'completed') status = 'partial'
    issues.push('未验证 ' + (expected || '必要自测'))
  }
  return {
    status,
    commands,
    issues,
    ...(recovered.length
      ? { recovered_issues: recovered.map((t) => t.tool + ' ' + (t.reason || '缺少工具结果')) }
      : {}),
    structured,
    validation: schema ? '生成后校验' : undefined,
  }
}
