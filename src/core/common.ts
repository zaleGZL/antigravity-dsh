import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'

export const version = '0.3.0-rc.2'
export const home = path.resolve(process.env.AGY_DSH_HOME || path.join(os.homedir(), '.antigravity-dsh'))
export const dataHome = () => path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export const id = () => randomUUID() as string
export class Failure extends Error {
  constructor(
    public code: string,
    message: string,
    public exit = 2,
  ) {
    super(message)
  }
}
export function check(ok: unknown, message: string, code = 'INVALID_ARGUMENT'): asserts ok {
  if (!ok) throw new Failure(code, message)
}
export function directory(p: string) {
  check(p && fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(), '目录不存在，请重新选择')
  return fs.realpathSync.native(p)
}
export function privateDir(p: string) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(p)
  check(st.isDirectory() && (!process.getuid || st.uid === process.getuid()), '私有目录归属无效')
  if (process.platform !== 'win32') fs.chmodSync(p, 0o700)
  return p
}
export function atomic(file: string, data: unknown) {
  const tmp = file + '.' + id()
  fs.writeFileSync(tmp, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, file)
}
export function redact(text: string) {
  return text
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/(?:data:image\/\S+;base64,|sk-|gh[pousr]_)[\w=+/-]{6,}/gi, '[已隐藏]')
    .replace(
      /((?:api[_-]?key|password|secret|token|authorization)["']?\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s,"']+/gi,
      '$1[已隐藏]',
    )
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[已隐藏]')
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
export function supported(v: string) {
  const [major, minor, patch] = v.replace(/^v/, '').split('.').map(Number)
  return major === 24
    ? minor > 22 || (minor === 22 && patch >= 3)
    : major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
}
