import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { check, dataHome, Failure } from '../../core/common.js'
import type { Route } from '../../core/state.js'

export type Model = { model: string; provider: string; efforts: string[]; images: boolean }
export const official = 'deepseek-official'
export const preferredDefaultRoute: Route = { provider: 'openai', model: 'ds-flash-max' }
export const fallbackDefaultRoute: Route = {
  provider: official,
  model: 'deepseek-flash',
  effort: 'max',
}
export const defaults: Model[] = ['deepseek-flash', 'deepseek-v4-pro'].map((model) => ({
  provider: official,
  model,
  efforts: ['off', 'low', 'high', 'max'],
  images: model === 'deepseek-flash',
}))
export function isSameRoute(a?: Route, b?: Route) {
  return !!a && !!b && a.provider === b.provider && a.model === b.model && (a.effort ?? '') === (b.effort ?? '')
}
type Providers = Record<string, PiAiProviderProfile>
type Row = {
  id?: string
  name?: string
  config?: Record<string, unknown>
  disabled?: boolean
  insert?: Row[]
}
const adapter = '@deepseek-ai/dsh-llm-pi-ai'
const invalid = () => new Failure('INVALID_MODEL_CONFIG', '无法解析 DSH 模型配置，请检查 DSH 的模型设置')

function rows(file: string): Row[] {
  if (!existsSync(file)) return []
  try {
    if (statSync(file).size > 2 ** 20) throw invalid()
    // Parse data only. Never load plugins, run Cordis expressions or echo YAML parser diagnostics.
    const raw = parse(readFileSync(file, 'utf8'), { logLevel: 'silent', maxAliasCount: 20 }) ?? []
    if (!Array.isArray(raw)) throw invalid()
    return raw.flatMap((r: Row) => (Array.isArray(r?.insert) ? r.insert : [r]))
  } catch {
    throw invalid()
  }
}

function validateProvider(provider: string, p: PiAiProviderProfile) {
  check(
    /^[\w.-]{1,128}$/.test(provider) && !(provider in Object.prototype) && provider !== official,
    '自定义服务商名称不可用',
  )
  check(p && typeof p === 'object' && !Array.isArray(p), '无效的服务商配置')
  if (p.baseURL !== undefined) {
    const url = typeof p.baseURL === 'string' && URL.parse(p.baseURL)
    check(
      url &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))),
      '自定义模型需使用 HTTPS 或本机回环地址，地址中不能包含凭据或查询参数',
    )
  }
  check(
    p.apiKeyEnv === undefined ||
      (typeof p.apiKeyEnv === 'string' &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.apiKeyEnv) &&
        !/^(?:DEEPSEEK_|DSH_|NODE_|PATH$|HOME$|USERPROFILE$)/i.test(p.apiKeyEnv)),
    '请为自定义服务商配置独立的 DSH 凭据引用',
  )
  check(!p.headers || !Object.keys(p.headers).length, '请通过 DSH 凭据引用认证，不支持内联请求头')
  // Only route data enters the SDK launch patch, never an inline secret or an executable expression.
  JSON.stringify(p, (key, value) => {
    if (
      /^(?:__proto__|constructor|prototype|api[_-]?key|authorization|token|password|secret)$/i.test(key) ||
      (typeof value === 'string' && value.includes('${{'))
    )
      throw invalid()
    return value
  })
}

export function hasProviderCredential(
  root: string,
  apiKeyEnv?: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!apiKeyEnv) return true
  if (root === dataHome() && /^[A-Z][A-Z0-9_]*_API_KEY$/.test(apiKeyEnv) && env[apiKeyEnv]?.trim())
    return true
  const cred = join(root, '.credentials.yaml')
  if (!existsSync(cred)) return false
  try {
    if (statSync(cred).size > 2 ** 20) return false
    const raw = parse(readFileSync(cred, 'utf8'), { logLevel: 'silent', maxAliasCount: 20 }) as {
      refs?: Record<string, unknown>
    } | null
    const val = raw?.refs?.[apiKeyEnv]
    return typeof val === 'string' && val.trim().length > 0
  } catch {
    return false
  }
}

function profileHasModel(profile: PiAiProviderProfile | undefined, modelId: string) {
  if (!profile) return false
  const list = (profile as { models?: unknown }).models
  if (!Array.isArray(list)) return false
  return list.some(
    (entry) =>
      entry === modelId ||
      (!!entry && typeof entry === 'object' && (entry as { id?: unknown }).id === modelId),
  )
}

export function resolveDefaultRoute(
  models: Model[],
  providers: Providers,
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Route {
  const preferred = models.find(
    (m) => m.provider === preferredDefaultRoute.provider && m.model === preferredDefaultRoute.model,
  )
  if (preferred && hasProviderCredential(root, providers[preferred.provider]?.apiKeyEnv, env)) {
    return { ...preferredDefaultRoute }
  }
  return { ...fallbackDefaultRoute }
}

export function modelSettings(root: string, env: NodeJS.ProcessEnv = process.env) {
  const desktop = join(root, 'profiles', 'desktop', 'cordis.patch.yml')
  const file = existsSync(desktop) ? desktop : join(root, 'profiles', 'web', 'cordis.patch.yml')
  const entries = new Map<string, Row>()
  const global = rows(join(root, 'cordis.patch.yml'))
  for (const row of [...rows(file), ...global]) {
    if (typeof row?.id !== 'string') continue
    entries.set(row.id, { ...entries.get(row.id), ...row })
  }
  const providers: Providers = Object.create(null)
  // Only the home patch, not the Desktop plugin list, is also applied to sdk-preset.
  const disabledClients = global.flatMap((r) =>
    r?.name === '@deepseek-ai/dsh-mcp-client' && r.id ? [r.id] : [],
  )
  for (const { id, name, config, disabled } of entries.values()) {
    if (disabled || !config) continue
    if (id === 'agent-default-model' || name === '@deepseek-ai/dsh-agent-default-model') {
      const { provider, model, reasoningEffort: effort } = config
      if (
        typeof provider !== 'string' ||
        typeof model !== 'string' ||
        (effort !== undefined && typeof effort !== 'string')
      )
        throw invalid()
    }
    if (name === adapter || id === 'llm-pi-ai') {
      if (
        config.providers !== undefined &&
        (!config.providers || typeof config.providers !== 'object' || Array.isArray(config.providers))
      )
        throw invalid()
      Object.assign(providers, config.providers)
    }
    if (name === adapter + '/provider') {
      const { provider, ...profile } = config
      if (typeof provider !== 'string') throw invalid()
      providers[provider] = profile
    }
  }
  for (const [key, profile] of Object.entries(providers)) validateProvider(key, profile)
  const preferredProfile = providers[preferredDefaultRoute.provider]
  const defaultRoute: Route =
    profileHasModel(preferredProfile, preferredDefaultRoute.model) &&
    hasProviderCredential(root, preferredProfile?.apiKeyEnv, env)
      ? { ...preferredDefaultRoute }
      : { ...fallbackDefaultRoute }
  return { providers, defaultRoute, disabledClients }
}

export async function describeModels(llm: Context['llm'], allowed: string[]) {
  const models: Model[] = []
  for (const { id: provider } of llm.listProviders()) {
    if (!allowed.includes(provider)) continue
    for (const { id } of await llm.listModels(provider)) {
      const info = await llm.resolveModelInfo(provider, id)
      models.push({
        provider,
        model: id,
        efforts: info.reasoning?.efforts.map((v) => v.id) ?? [],
        images: info.inputModalities?.includes('image') ?? false,
      })
    }
  }
  return models
}

export async function localOptions(
  root: string,
  settings = modelSettings(root),
  env: NodeJS.ProcessEnv = process.env,
) {
  const providers = Object.fromEntries(
    Object.entries(settings.providers).map(([id, { apiKeyEnv: _, ...profile }]) => [id, profile]),
  )
  if (!Object.keys(providers).length) {
    return {
      models: defaults,
      defaultRoute: resolveDefaultRoute(defaults, settings.providers, root, env),
    }
  }
  // The local catalog resolves built-in defaults, modelOverrides and hand-written routes using
  // DSH itself. There is no auth, session, tool, discovery request or inference in this context.
  const { default: Llm } = await import('@deepseek-ai/dsh-llm')
  const pi = await import('@deepseek-ai/dsh-llm-pi-ai')
  const ctx = new Context()
  const runtime = ctx.plugin(Llm)
  try {
    await runtime.await()
    const plugin = ctx.plugin(pi, { providers })
    try {
      await plugin.await()
      const custom = await describeModels(ctx.llm, Object.keys(providers))
      const models = [...custom, ...defaults]
      return {
        models,
        defaultRoute: resolveDefaultRoute(models, settings.providers, root, env),
      }
    } finally {
      await plugin.dispose()
    }
  } catch {
    throw invalid()
  } finally {
    await runtime.dispose()
  }
}

// A broken provider must not prevent the user from choosing offline history import.
export async function selectionOptions(root: string) {
  try {
    return await localOptions(root)
  } catch (e) {
    if (!(e instanceof Failure)) throw e
    return { models: [], defaultRoute: null, modelError: e.message }
  }
}
