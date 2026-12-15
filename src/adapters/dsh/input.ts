import { basename, join, resolve } from 'node:path'
import { existsSync, readFileSync, statSync, rmSync } from 'node:fs'
import { type SdkPromptContentBlock, type SdkEncodedImageBlock } from '@deepseek-ai/dsh-sdk-client'
import { check, atomic, privateDir, id, home, Failure } from '../../core/common.js'
import type { Route } from '../../core/state.js'
import type { Args } from '../../cli/args.js'
import { launch } from './launch.js'
import { defaults, fallbackDefaultRoute, modelSettings, type Model } from './models.js'
export type { Model } from './models.js'

export const GLOBAL_PROMPT_PREFIX = '请不要过度思考'

export function prependGlobalPrompt(prompt: string) {
  const trimmed = prompt.trimStart()
  if (
    trimmed === GLOBAL_PROMPT_PREFIX ||
    trimmed.startsWith(GLOBAL_PROMPT_PREFIX + '\n') ||
    trimmed.startsWith(GLOBAL_PROMPT_PREFIX + '\r\n')
  )
    return prompt
  return prompt ? `${GLOBAL_PROMPT_PREFIX}\n\n${prompt}` : GLOBAL_PROMPT_PREFIX
}

export function choose(
  a: Args,
  bound?: Route,
  models = defaults,
  preferred: Route = fallbackDefaultRoute,
): Route {
  check(!a.s('tier') || a.s('tier') === 'default', '此入口不提供通用速度档位', 'UNSUPPORTED_TIER')
  check(!a.s('preset') || a.s('preset') === 'standard', '仅支持经检查的 standard 预设')
  const baseline = bound ?? preferred
  const requested = a.s('model')
  const source = a.s('provider')
  let model = requested ?? baseline.model
  let provider = source ?? baseline.provider
  if (requested && !source && requested !== bound?.model) {
    const candidates = models.filter((m) => m.model === requested)
    if (candidates.length > 1)
      throw new Failure('AMBIGUOUS_MODEL', '多个服务商提供同名模型，请指定 --provider')
    if (candidates.length === 1) provider = candidates[0].provider
  } else if (source && !requested && source !== baseline.provider) {
    const candidates = models.filter((m) => m.provider === source)
    check(
      source === preferred.provider || candidates.length === 1,
      '请同时指定服务商和模型',
      'UNSUPPORTED_ROUTE',
    )
    model = source === preferred.provider ? preferred.model : candidates[0].model
  }
  const match = models.find((m) => m.provider === provider && m.model === model)
  check(match, 'DSH 未提供此模型，请核对服务商、模型和凭据后运行 sync-options', 'UNSUPPORTED_ROUTE')
  const effort =
    a.s('effort') ??
    (baseline.model === model && baseline.provider === provider ? baseline.effort : undefined)
  check(!effort || match.efforts.includes(effort), '该模型不支持指定推理强度')
  return effort ? { provider, model, effort } : { provider, model }
}

export function acceptsImages(models: Model[], route: Route) {
  return models.some((m) => m.provider === route.provider && m.model === route.model && m.images)
}

export async function options(dir: string, root: string) {
  const work = privateDir(join(home, 'probe-' + id()))
  try {
    atomic(join(work, 'control.json'), {})
    const settings = modelSettings(root)
    const { defaultRoute } = settings
    const c = launch(dir, root, work, true, process.env, { settings })
    try {
      c.start()
      await c.initialize({ cwd: dir, provider: defaultRoute.provider, model: defaultRoute.model })
      return JSON.parse(readFileSync(join(work, 'models.json'), 'utf8')) as Model[]
    } finally {
      await c.close()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
function file(p: string, max: number) {
  const f = resolve(p)
  check(existsSync(f) && statSync(f).isFile() && statSync(f).size <= max, '输入不可读或超限 ' + basename(f))
  const bytes = readFileSync(f)
  check(bytes.length <= max, '输入文件过大')
  return bytes
}
export function input(a: Args, route: Route, models = defaults) {
  const source = [a.s('input'), a.s('task-file'), a.s('prompt-file')].filter(Boolean)
  const inline = a.s('prompt')
  check(
    source.length + Number(a.has('stdin')) + Number(inline !== undefined) <= 1,
    '内联、文件和标准输入互斥',
  )
  const text =
    inline ??
    (a.has('stdin')
      ? readFileSync(0, 'utf8')
      : source[0]
        ? new TextDecoder('utf-8', { fatal: true }).decode(file(source[0], 1024 * 1024))
        : '')
  check(Buffer.byteLength(text) <= 1024 * 1024 && (text.trim() || a.cmd === 'review'), '缺少任务或任务过长')
  check(!a.images.length || acceptsImages(models, route), '目标模型不支持图片')
  const images: SdkEncodedImageBlock[] = []
  let total = 0
  for (const p of a.images) {
    const buf = file(p, 8 * 1024 * 1024)
    total += buf.length
    const h = buf.toString('hex', 0, 12)
    const mimeType = h.startsWith('89504e470d0a1a0a')
      ? 'image/png'
      : h.startsWith('ffd8ff')
        ? 'image/jpeg'
        : /^47494638(37|39)61/.test(h)
          ? 'image/gif'
          : /^52494646.{8}57454250/.test(h)
            ? 'image/webp'
            : undefined
    check(mimeType && total <= 20 * 1024 * 1024 && images.length < 10, '图片类型错误或超限 ' + basename(p))
    images.push({ type: 'image', mimeType, name: basename(p), data: buf.toString('base64') })
  }
  return {
    text,
    images,
    blocks: (prompt: string): SdkPromptContentBlock[] => [{ type: 'text', text: prompt }, ...images],
  }
}
