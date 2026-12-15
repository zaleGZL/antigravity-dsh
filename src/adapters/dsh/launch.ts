import { HarnessClient, type HarnessClientOptions } from '@deepseek-ai/dsh-sdk-client'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { check, atomic, version, dataHome } from '../../core/common.js'

import { modelSettings, official } from './models.js'
import { logIndex } from './history.js'
const req = createRequire(import.meta.url)
export function launch(
  dir: string,
  root: string,
  work: string,
  review: boolean,
  env = process.env,
  {
    provider,
    settings,
    onUserQuestion,
  }: {
    provider?: string
    settings?: ReturnType<typeof modelSettings>
    onUserQuestion?: HarnessClientOptions['onUserQuestion']
  } = {},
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
  const { providers, disabledClients } = settings ?? modelSettings(root)
  if (provider && provider !== official)
    check(providers[provider], '自定义服务商已不可用，请重新选择', 'UNSUPPORTED_ROUTE')
  const selected = provider ? (provider === official ? {} : { [provider]: providers[provider] }) : providers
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
    ...(!provider || provider === official ? ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'] : []),
  ])
    if (env[key]) filtered[key] = env[key]
  const refs = new Set<string>()
  for (const { apiKeyEnv } of Object.values(selected)) {
    if (!apiKeyEnv) continue
    refs.add(apiKeyEnv)
    // Never import an arbitrary environment variable requested by an alternate --dsh-home.
    if (root === dataHome() && /^[A-Z][A-Z0-9_]*_API_KEY$/.test(apiKeyEnv) && env[apiKeyEnv])
      filtered[apiKeyEnv] = env[apiKeyEnv]
  }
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
        !Array.from(readFileSync(file, 'utf8').matchAll(/^\s*(?:export\s+)?([\w.]+)\s*=/gm)).some(
          ([, key]) => /^(?:DEEPSEEK_|DSH_|NODE_OPTIONS)/.test(key) || refs.has(key),
        ),
        '检测到可能改变路由的 .env，请先核对',
      )
  }
  const plugins: any[] = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent.' } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context', config: {} },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: {} },
    {
      id: 'tool-fs-search',
      name: '@deepseek-ai/dsh-tool-fs-search',
      config: { sampleOverCapGlobResults: false },
    },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: {} },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        {
          id: 'tool-result-pruner',
          name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    },
  ]
  if (!review) {
    if (process.platform !== 'win32')
      plugins.push({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: {} })
    plugins.push({
      id: 'tool-web',
      name: '@deepseek-ai/dsh-tool-web',
      config: { fetch: true, searchTimeoutMs: 60000 },
    })
  }
  const patch: any[] = [
    'hmr',
    'schedule',
    'mcp-manager',
    'tool-plugin-manager',
    'session-title-llm',
    'session-log-deepseek',
    ...disabledClients,
  ].map((id) => ({ id, disabled: true }))
  patch.push({ id: 'llm-pi-ai', config: { providers: selected } })
  if (logIndex(root).compression === 'none')
    patch.push({
      id: 'session-persistence-jsonl',
      config: { root: join(root, 'sessions'), compression: 'none' },
    })
  patch.push({ id: 'preset-standard', config: { id: 'standard', order: 1, plugins } })
  patch.push({
    insert: [
      {
        id: 'agy-dsh-guard',
        name: fileURLToPath(new URL('./guard.js', import.meta.url)),
        config: { work, providers: provider ? [provider] : [official, ...Object.keys(selected)] },
      },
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
    onUserQuestion,
    requestTimeoutMs: 60000,
  })
}
