// Run with LiteMiyu on PATH: node --import tsx/esm scripts/verify-litemiyu-backend.ts
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'
import { liteMiyuBackend as backend } from '../src/backends/litemiyu/index.js'

const dir = await mkdtemp(join(tmpdir(), 'dsh-litemiyu-'))
const requests: string[] = []
const server = createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += chunk
  requests.push(body)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (delta: object, finishReason: string | null = null) => response.write(
    `data: ${JSON.stringify({ id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'm1',
      choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
  )
  send({ role: 'assistant', content: 'LiteMiyu ' })
  send({ content: 'works' })
  send({}, 'stop')
  response.end('data: [DONE]\n\n')
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

process.env.LITEMIYU_HOME = dir
process.env.LITEMIYU_CATALOG_UPDATE = 'false'
process.env.DSH_TUI_VERIFY_LITEMIYU_KEY = 'fixture-key'
const host = { cwd: dir, dataDir: join(dir, 'tui'), locale: () => 'en' as const, debug() {}, warn() {} }

async function talk(session: AgentSession, text: string) {
  const events: AgentEvent[] = []
  let unsubscribe = () => {}
  const done = new Promise<void>(resolve => {
    unsubscribe = session.subscribe(batch => {
      events.push(...batch)
      if (batch.some(event => event.type === 'turn.end')) resolve()
    })
  })
  const timer = AbortSignal.timeout(15000)
  const timeout = new Promise<never>((_, reject) => timer.addEventListener('abort', () => reject(timer.reason), { once: true }))
  try {
    assert.equal((await session.submit({ text, clientMessageId: text }, 'turn')).accepted, true)
    await Promise.race([done, timeout])
    assert.ok(events.some(event => event.type === 'pending.changed' && event.claimed?.includes(text)))
    assert.ok(events.some(event => event.type === 'assistant.delta' && event.delta.kind === 'text'))
    assert.ok(events.some(event => event.type === 'assistant.message' && event.blocks.some(block => block.text === 'LiteMiyu works')))
    assert.ok(events.some(event => event.type === 'turn.end' && event.reason.kind === 'completed'))
  } finally {
    unsubscribe()
    await session.dispose()
  }
}

try {
  await mkdir(join(dir, 'config'))
  const { port } = server.address() as AddressInfo
  await writeFile(join(dir, 'config', 'config.toml'), `
[providers.fake]
driver = "openai-chat"
base_url = "http://127.0.0.1:${port}/v1"
key = { env = "DSH_TUI_VERIFY_LITEMIYU_KEY" }
[providers.fake.models.m1]
[models]
chat = "fake/m1"
`)
  assert.equal((await backend.detect(host)).installed, true)
  const first = await backend.open({ kind: 'create', cwd: dir }, host)
  await talk(first, 'first prompt')
  const id = backend.launch!.sessionPrefs(host).lastSession()
  assert.equal(first.ref.sessionId, id)
  assert.ok(id)
  await assert.rejects(backend.open({ kind: 'resume', sessionId: '../invalid' }, host))
  const resumed = await backend.open({ kind: 'resume', sessionId: id }, host)
  const history = await resumed.history()
  assert.ok(history.some(event => event.type === 'user.message' && event.text === 'first prompt'))
  assert.ok(history.some(event => event.type === 'assistant.message' && event.blocks.some(block => block.text === 'LiteMiyu works')))
  await talk(resumed, 'second prompt')
  assert.equal(requests.length, 2)
  assert.match(requests[1]!, /first prompt/)
  assert.match(requests[1]!, /second prompt/)
  console.log('PASS LiteMiyu streamed reply, native history, and resumed context')
} finally {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
}
