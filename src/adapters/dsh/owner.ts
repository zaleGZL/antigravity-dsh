/** Optional, local-only cooperation with a client already holding a DSH session. */
import net from 'node:net'
import fs from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import type { SdkPromptContentBlock, HarnessClient, HarnessNotification } from '@deepseek-ai/dsh-sdk-client'
import { atomic, check, Failure, hash, id, privateDir, sleep } from '../../core/common.js'
import type { StateStore, Binding, Route } from '../../core/state.js'
import { Timeline, type PublicEvent } from './events.js'

type Scope = { root: string; workspace: string; sid: string; route: Route }
type Job = Scope & {
  rid: string
  bid: string
  revision: number
  conv: string
  plan?: string
  permission: 'workspace-write'
  digest: string
}
type Result = ReturnType<Timeline['result']>
type Handle = { message: string; done: Promise<Result>; cancel: () => Promise<boolean> }
export interface Holder extends Scope {
  images: boolean
  ready: () => Promise<boolean>
  enqueue: (rid: string, blocks: SdkPromptContentBlock[], emit: (e: PublicEvent) => void) => Promise<Handle>
  quit?: () => Promise<void>
}
const address = (db: StateStore, s: Scope) =>
  join(db.base, 'holders', hash(JSON.stringify([s.root, s.sid])) + '.json')
function read(socket: net.Socket, limit = 32 * 1024 * 1024) {
  return new Promise<any>((ok, fail) => {
    let buf = '',
      settled = false
    socket.setEncoding('utf8')
    socket.setTimeout(8000, () => socket.destroy())
    socket.on('data', (chunk) => {
      if (settled) return
      buf += chunk
      if (buf.length > limit) {
        socket.destroy()
        return
      }
      if (buf.endsWith('\n')) {
        settled = true
        try {
          ok(JSON.parse(buf))
        } catch {
          fail(Error('无效的持有者消息'))
        }
      }
    })
    socket.on('error', fail)
    socket.on('close', () => {
      if (!settled) fail(Error('通信已中断'))
    })
  })
}
function verify(db: StateStore, h: Holder, j: Job) {
  const b = db.binding(j.conv, j.bid, j.revision),
    r = db.run(b, j.rid)
  check(
    b.mode === 'delegate' &&
      r.op === 'resume' &&
      r.session === h.sid &&
      j.sid === h.sid &&
      r.root === h.root &&
      j.root === h.root &&
      j.workspace === r.workspace &&
      r.workspace === h.workspace,
    '目标不匹配',
  )
  check(
    j.plan === r.plan &&
      j.permission === 'workspace-write' &&
      j.route.model === h.route.model &&
      j.route.provider === h.route.provider &&
      j.route.effort === h.route.effort,
    '授权范围或路由不匹配',
  )
  return r
}
export async function serveHolder(db: StateStore, h: Holder) {
  check(process.platform !== 'win32', '尚未验证该平台的本地通信权限')
  privateDir(join(db.base, 'holders'))
  const descriptor = address(db, h)
  check(!fs.existsSync(descriptor), '已有持有者登记，请先核对')
  const tmp = fs.mkdtempSync('/tmp/agy-dsh-owner-'),
    path = join(tmp, 'ipc'),
    token = id()
  const tickets = new Map<string, { digest: string; until: number }>()
  const jobs = new Map<
    string,
    { handle: Handle; events: PublicEvent[]; result?: Result; lost?: boolean; cancelled?: boolean }
  >()
  async function respond({ key, action, job, ticket, blocks, message, offset }: any) {
    check(key === token, '无效身份')
    const r = verify(db, h, job)
    if (action === 'probe') {
      check(r.state === 'starting' && !r.attempted && (await h.ready()), '当前不可协作')
      const proof = id()
      tickets.set(proof, { digest: hash(JSON.stringify(job)), until: Date.now() + 30000 })
      return { proof, images: h.images, canQuit: !!h.quit }
    }
    if (action === 'enqueue' || action === 'quit') {
      const entry = tickets.get(ticket)
      tickets.delete(ticket)
      check(
        entry && entry.until > Date.now() && entry.digest === hash(JSON.stringify(job)) && (await h.ready()),
        '无效或过期的投递授权',
      )
      if (action === 'quit') {
        check(h.quit && !r.attempted, '不可关闭')
        await h.quit()
        return { released: true }
      }
      check(
        r.attempted &&
          r.state === 'starting' &&
          Array.isArray(blocks) &&
          hash(JSON.stringify(blocks)) === job.digest &&
          !jobs.has(job.rid),
        '请求内容或状态不符',
      )
      check(h.images || blocks.every((b: any) => b.type === 'text'), '不能转交附件')
      const events: PublicEvent[] = []
      const handle = await h.enqueue(job.rid, blocks, (e) => events.push(e))
      const rec = { handle, events } as NonNullable<ReturnType<typeof jobs.get>>
      jobs.set(job.rid, rec)
      void handle.done.then(
        (result) => {
          rec.result = result
        },
        () => {
          rec.lost = true
        },
      )
      return { message: handle.message, rid: job.rid }
    }
    const rec = jobs.get(job.rid)
    check(rec && message === rec.handle.message && message === r.message, '回执不符')
    if (action === 'cancel') {
      check(r.state === 'stopping', '没有取消请求')
      if (!rec.result && !rec.cancelled) rec.cancelled = await rec.handle.cancel()
    } else check(action === 'status', '未知持有者操作')
    return {
      message,
      events: rec.events.slice(offset),
      result: rec.result,
      lost: rec.lost,
      cancelled: rec.cancelled,
    }
  }
  const server = net.createServer((socket) => {
    void read(socket)
      .then(respond)
      .then((value) => socket.end(JSON.stringify(value) + '\n'))
      .catch(() => socket.end('{"refused":true}\n'))
  })
  server.listen(path)
  await once(server, 'listening')
  fs.chmodSync(path, 0o600)
  atomic(descriptor, { path, token })
  return () => {
    server.close()
    fs.rmSync(descriptor, { force: true })
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
export async function forward(
  db: StateStore,
  b: Binding,
  rid: string,
  route: Route,
  blocks: SdkPromptContentBlock[],
  emit: (e: PublicEvent) => void,
  quit: boolean,
) {
  const r = db.run(b, rid)
  const job: Job = {
    sid: r.session!,
    root: r.root,
    workspace: r.workspace,
    route,
    rid,
    bid: b.bid,
    conv: b.conv,
    revision: b.revision,
    plan: r.plan,
    permission: 'workspace-write',
    digest: hash(JSON.stringify(blocks)),
  }
  const file = address(db, job)
  if (!fs.existsSync(file) || !process.getuid) return
  const st = fs.lstatSync(file)
  check(st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0, '持有者身份不可验证')
  const { path, token } = JSON.parse(fs.readFileSync(file, 'utf8'))
  const sock = fs.lstatSync(path, { throwIfNoEntry: false })
  if (!sock?.isSocket() || sock.uid !== process.getuid() || sock.mode & 0o077) return
  async function request(action: string, extra: object = {}) {
    const socket = net.createConnection(path)
    const result = read(socket)
    socket.write(JSON.stringify({ key: token, job, action, ...extra }) + '\n')
    try {
      return await result
    } finally {
      socket.destroy()
    }
  }
  const offered = await request('probe').catch(() => null)
  if (!offered?.proof) return
  if (quit) {
    if (offered.canQuit) await request('quit', { ticket: offered.proof })
    return
  }
  if (!offered.images && blocks.some((i) => i.type === 'image')) return
  check(db.update(b, rid, { attempted: true, stage: '等待持有者回执' }).state === 'starting', '投递已取消')
  try {
    const { message, rid: returned } = await request('enqueue', { ticket: offered.proof, blocks })
    check(message && returned === rid, '缺少持有者回执')
    db.update(b, rid, { message, state: 'running', stage: '已送达持有者' })
    let offset = 0
    for (;;) {
      const stopping = db.run(b, rid).state === 'stopping'
      const status = await request(stopping ? 'cancel' : 'status', { message, offset })
      check(message === status.message && !status.lost, '持有者已断线')
      for (const event of status.events) emit(event)
      offset += status.events.length
      if (status.result) return status.result as Result
      if (status.cancelled) throw new Failure('CANCELLED', '持有者已确认取消', 130)
      if (stopping) throw Error('持有者无法确认取消')
      await sleep(400)
    }
  } catch (e) {
    if (e instanceof Failure && e.exit === 130) throw e
    db.update(b, rid, { state: 'unknown', stage: '持有者投递或取消结果待核对' })
    throw new Failure('OWNER_UNKNOWN', '请核对持有者会话，禁止重发', 1)
  }
}
/** A dedicated SDK client, never a shared Desktop process, can cancel by closing its own transport. */
export function sdkHolder(client: HarnessClient, scope: Scope, images: boolean): Holder {
  let busy = false
  return {
    ...scope,
    images,
    ready: async () => !busy && (await client.getWorkingDirectory(scope.sid)) === scope.workspace,
    enqueue: async (_rid, blocks, emit) => {
      check(!busy, '持有者忙碌')
      busy = true
      const sub = client.subscribeSessionTree(scope.sid)
      const message = await client.prompt(scope.sid, blocks)
      const timeline = new Timeline(scope.sid, message, emit)
      const drain = () => {
        let event: HarnessNotification | undefined
        while ((event = sub.tryNext())) timeline.accept(event)
      }
      const timer = setInterval(drain, 100)
      const done = client
        .request('session/wait', { sessionId: scope.sid }, 3600000)
        .then(() => {
          drain()
          return timeline.result()
        })
        .finally(() => {
          clearInterval(timer)
          sub.close()
          busy = false
        })
      return {
        message,
        done,
        cancel: async () => {
          await client.close()
          return true
        },
      }
    },
  }
}
