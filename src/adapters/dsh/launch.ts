import { HarnessClient, type HarnessClientOptions } from '@deepseek-ai/dsh-sdk-client'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { check, atomic, version } from '../../core/common.js'

import { logIndex } from './history.js'
const req = createRequire(import.meta.url)
export function launch(
  dir: string,
  root: string,
  work: string,
  review: boolean,
  env = process.env,
  question?: HarnessClientOptions['onUserQuestion'],
) {
  for (const name of ['dsh', 'dsh-sdk-client'])
    check(req('@deepseek-ai/' + name + '/package.json').version === version, 'DSH 版本不兼容')
  const profile = join(root, 'profiles', 'sdk-preset')
  for (const file of ['cordis.yml', 'cordis.patch.yml']) {
    const path = join(profile, file)
    if (existsSync(path))
      check(
        readFileSync(path, 'utf8')
          .split('\n')
          .filter((l) => !l.trim().startsWith('#'))
          .join('')
          .trim() === '[]',
        '检测到自定义 sdk-preset 配置，无法核验工具权限',
      )
  }
  if (existsSync(join(profile, 'package.json'))) {
    const p = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    check(
      !Object.keys(p.dependencies || {}).length &&
        JSON.stringify(p.dsh?.profile?.bundles) ===
          JSON.stringify([
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-sdk-app',
            '@deepseek-ai/dsh-sdk-preset',
          ]),
      '未经核验的 DSH 组合',
    )
  }
  const filtered: NodeJS.ProcessEnv = {}
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SystemRoot',
    'LANG',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
  ])
    if (env[key]) filtered[key] = env[key]
  const endpoint = filtered.DEEPSEEK_BASE_URL
  if (endpoint)
    check(
      /^https:\/\/api\.deepseek\.com\/?$/.test(endpoint) ||
        (/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) && env.AGY_DSH_LOCAL === '1'),
      '未核实自定义提供方，拒绝转发',
    )
  for (const file of [join(dir, '.env'), join(root, '.env'), join(env.HOME || dir, '.env')]) {
    if (existsSync(file))
      check(
        !/^\s*(?:export\s+)?(?:DEEPSEEK_|DSH_|NODE_OPTIONS)/m.test(readFileSync(file, 'utf8')),
        '检测到可能改变路由的 .env，请先核对',
      )
  }
  const allowed = [
    'persona',
    'tool-fs',
    'tool-fs-search',
    'tool-ask-user',
    ...(!review && process.platform !== 'win32' ? ['tool-bash'] : []),
  ]
  const plugins = allowed.map((id) => ({
    id,
    name: '@deepseek-ai/dsh-' + id,
    config:
      id === 'persona'
        ? { prefix: 'You are a coding agent.' }
        : id === 'tool-fs-search'
          ? { sampleOverCapGlobResults: false }
          : {},
  }))
  const patch: any[] = [
    'hmr',
    'schedule',
    'mcp-manager',
    'tool-plugin-manager',
    'session-title-llm',
    'session-log-deepseek',
  ].map((id) => ({ id, disabled: true }))
  if (logIndex(root).compression === 'none')
    patch.push({
      id: 'session-persistence-jsonl',
      config: { root: join(root, 'sessions'), compression: 'none' },
    })
  patch.push({ id: 'preset-standard', config: { id: 'standard', order: 1, plugins } })
  patch.push({
    insert: [
      { id: 'agy-dsh-guard', name: fileURLToPath(new URL('./guard.js', import.meta.url)), config: { work } },
    ],
  })
  const path = join(work, 'launch.patch.yml')
  atomic(path, patch)
  return new HarnessClient({
    profile: 'sdk-preset',
    dshHome: root,
    processCwd: dir,
    patches: [path],
    dshBin: join(dirname(req.resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js'),
    env: {
      ...filtered,
      DSH_PRIMARY_RUNTIME: '',
      DSH_PERMISSION_MODE: review ? 'read-only' : 'workspace-write',
      DSH_MAX_TOKENS_AS_SUCCESS: 'false',
      DSH_AGENTS_HOME: join(root, 'agents'),
    },
    onUserQuestion: question,
    requestTimeoutMs: 60000,
  })
}
