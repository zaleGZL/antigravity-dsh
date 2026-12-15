import { parseArgs } from 'node:util'
import { check } from '../core/common.js'
export const help = `Antigravity × DSH
  doctor | list-options | sync-options | list-projects | list-sessions [目录] [--all|--unassigned] [--limit N --offset N --search 关键词]
  show-session ID [--turns N] | init-shared [目录] [--exclude-state]
  bind 目录 --conv-id ID [--session ID --mode delegate|antigravity-only --provider 服务商 --model 名称 --effort 强度]
  execute|resume|fork|review 目录 --conv-id ID --request-id ID (--prompt 正文|--input 文件|--stdin)
    [--provider 服务商 --model 名称 --effort 强度] [--image 路径 ...] [--session ID|--last] [--worktree] [--base 分支 --adversarial]
    [--structured|--schema 文件] [--output 文件] [--verbose] [--no-queue-on-lock]
  status | quota --balance | diff | stop | exit | rename | confirm | approve | answer | reconcile | set-status | select | cleanup-worktree
  --owner 仅向已启用并核实的协作持有者投递。--timeout 秒数 设置写权等待上限。
  绑定操作请带 --conv-id ID。使用 --run-id 指定运行。`
const flags = [
  'owner',
  'help',
  'verbose',
  'last',
  'stdin',
  'worktree',
  'structured',
  'require-schema',
  'adversarial',
  'all',
  'unassigned',
  'exclude-state',
  'force',
  'no-isolate',
  'queue-on-lock',
  'no-queue-on-lock',
  'quit-app-on-lock',
  'confirm-quit',
  'confirmed',
  'balance',
  'allow',
  'cancel',
  'one-shot',
  'delete-branch',
  'no-tests',
]
const strings = [
  'reuse-run',
  'conv-id',
  'request-id',
  'run-id',
  'session',
  'workspace',
  'mode',
  'title',
  'model',
  'effort',
  'provider',
  'tier',
  'dsh-home',
  'prompt',
  'input',
  'task-file',
  'schema',
  'output',
  'base',
  'status',
  'limit',
  'offset',
  'search',
  'turns',
  'sync-run-id',
  'receipt',
  'revision',
  'binding-id',
  'plan',
  'approval',
  'answer',
  'question-id',
  'timeout',
  'target',
  'retry-of',
  'check',
  'risk',
  'reason',
  'prompt-file',
  'timeout-ms',
  'preset',
]
export function args(argv: string[]) {
  const options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }> = Object.create(null)
  for (const k of flags) options[k] = { type: 'boolean' }
  for (const k of strings) options[k] = { type: 'string' }
  options.image = { type: 'string', multiple: true }
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true })
  const [cmd = 'help', target] = positionals
  check(positionals.length <= 2, '多余参数')
  const s = (name: string) => values[name] as string | undefined
  const has = (name: string) => values[name] === true
  const num = (key: string, def: number, max = 1e6) => {
    const n = Number(s(key) ?? def)
    check(Number.isSafeInteger(n) && n >= 0 && n <= max, '参数超出范围 ' + key)
    return n
  }
  return { cmd, target, s, has, num, images: (values.image ?? []) as string[] }
}
export type Args = ReturnType<typeof args>
