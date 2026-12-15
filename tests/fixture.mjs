import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
export function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-dsh-')))
  const dir = join(root, '项目 测试')
  mkdirSync(dir)
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    DSH_HOME: join(root, 'dsh'),
    AGY_DSH_HOME: join(root, 'private'),
    AGY_DSH_NODE: process.execPath,
    DEEPSEEK_API_KEY: 'dummy-local',
    SystemRoot: process.env.SystemRoot,
  }
  const call = (...args) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['plugin/runtime/cli/main.js', ...args], { env })
      let out = '',
        err = ''
      p.stdout.on('data', (c) => (out += c))
      p.stderr.on('data', (c) => (err += c))
      p.stdin.end()
      p.once('error', reject)
      p.once('close', (exit) => {
        try {
          resolve({ ...JSON.parse(out), exit })
        } catch {
          reject(Error([exit, out, err].join('\n')))
        }
      })
    })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { dir, env, root, call }
}
export async function fakeModel(t, env, reply = () => '模拟答复') {
  const calls = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const c of req) data += c
    const body = JSON.parse(data)
    calls.push(body)
    const answer = reply(body, calls.length)
    if (!answer) return
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type, obj) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...obj }) + '\n\n')
    const tool = typeof answer !== 'string'
    send('message_start', {
      message: {
        type: 'message',
        role: 'assistant',
        id: 'msg-' + calls.length,
        model: body.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    })
    send('content_block_start', {
      index: 0,
      content_block: tool
        ? { type: 'tool_use', id: 'tool-' + calls.length, name: answer.name, input: {} }
        : { type: 'text', text: '' },
    })
    send('content_block_delta', {
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(answer.input) }
        : { type: 'text_delta', text: answer },
    })
    send('content_block_stop', { index: 0 })
    send('message_delta', {
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    })
    send('message_stop', {})
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:' + server.address().port
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return calls
}
