import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomic, hash } from '../core/common.js'
import type { Binding } from '../core/state.js'
export async function balance(b: Binding, base: string, enabled: boolean, env = process.env, send = fetch) {
  const key = env.DEEPSEEK_API_KEY
  if (
    !enabled ||
    b.mode !== 'delegate' ||
    b.route?.provider !== 'deepseek-official' ||
    !key ||
    (env.DEEPSEEK_BASE_URL && !/^https:\/\/api\.deepseek\.com\/?$/.test(env.DEEPSEEK_BASE_URL)) ||
    existsSync(join(b.root, '.credentials.yaml'))
  )
    return { available: false, reason: '仅支持明确启用的官方环境变量密钥，当前路由无法核实' }
  const cache = join(base, 'balance-' + hash(b.root + '\0' + key) + '.json')
  try {
    const resp = await send('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    })
    if (!resp.ok) throw Error()
    const d = (await resp.json()) as {
      is_available: boolean
      balance_infos: { currency: string; total_balance: string }[]
    }
    if (typeof d.is_available !== 'boolean' || !Array.isArray(d.balance_infos) || !d.balance_infos.length)
      throw Error()
    const balances = d.balance_infos.map((info) => {
      if (!/^[A-Z]{3}$/.test(info.currency) || !/^[-\d.]+$/.test(info.total_balance)) throw Error()
      return { currency: info.currency, amount: info.total_balance }
    })
    const result = { available: true, usable: d.is_available, balances, time: Date.now(), stale: false }
    atomic(cache, result)
    return result
  } catch {
    return existsSync(cache)
      ? { ...JSON.parse(readFileSync(cache, 'utf8')), stale: true }
      : { available: false, reason: '余额查询失败' }
  }
}
