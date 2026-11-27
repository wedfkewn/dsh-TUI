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
    const blocks = text === 'first prompt' ? [
      { type: 'text', text },
      { type: 'text', text: '<attached-file path="notes.txt">\nfixture-file-content\n</attached-file>' },
    ] : undefined
    assert.equal((await session.submit({ text, clientMessageId: text, blocks }, 'turn')).accepted, true)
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
[providers.fake.models.m2]
window = 32000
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
  const catalog = backend.catalog!
  const corrupt = '11111111-1111-4111-8111-111111111111'
  const child = '22222222-2222-4222-8222-222222222222'
  const sessions = join(dir, 'data', 'sessions')
  await mkdir(join(sessions, corrupt))
  await mkdir(join(sessions, child))
  await writeFile(join(sessions, child, '000000000001.jsonl'), JSON.stringify({
    kind: 'session.created', body: { parent: id, cwd: dir },
  }) + '\n')
  assert.equal(await catalog.info?.(corrupt), undefined)
  assert.equal(await catalog.info?.(child), undefined)
  const rows = await catalog.list({ cwd: dir })
  assert.deepEqual(rows.map(row => row.id), [id])
  assert.equal(rows[0]?.backendId, 'litemiyu')
  assert.equal(rows[0]?.title.text, 'first prompt')
  assert.deepEqual(await catalog.list({ cwd: join(dir, 'other') }), [])
  assert.deepEqual((await catalog.list({ allProjects: true })).map(row => row.id), [id])
  assert.equal((await catalog.info?.(id, dir))?.id, id)
  assert.deepEqual((await catalog.preview?.(id, { limit: 2 }))?.map(entry => [entry.role, entry.text]),
    [['user', 'first prompt\n<attached-file path="notes.txt">\nfixture-file-content\n</attached-file>'], ['assistant', 'LiteMiyu works']])
  const resumed = await backend.open({ kind: 'resume', sessionId: rows[0]!.id }, host)
  const history = await resumed.history()
  assert.ok(history.some(event => event.type === 'user.message' && event.text.startsWith('first prompt')))
  assert.ok(history.some(event => event.type === 'assistant.message' && event.blocks.some(block => block.text === 'LiteMiyu works')))
  const models = resumed.capabilities.models
  if (models) {
    assert.deepEqual((await models.list()).map(model => model.id), ['fake/m1', 'fake/m2'])
    assert.equal((await models.set({ model: 'fake/missing' })).kind, 'refused')
    assert.equal((await models.set({ model: 'fake/m2' })).kind, 'switched')
  }
  await talk(resumed, 'second prompt')
  if (models) {
    assert.equal(JSON.parse(requests[1]!).model, 'm2')
    assert.equal(models.current().model, 'fake/m2')
    const reopened = await backend.open({ kind: 'resume', sessionId: id }, host)
    assert.equal(reopened.capabilities.models?.current().model, 'fake/m2')
    await reopened.dispose()
  }
  assert.equal(requests.length, 2)
  assert.match(requests[0]!, /fixture-file-content/)
  assert.match(requests[1]!, /first prompt/)
  assert.match(requests[1]!, /second prompt/)
  console.log('PASS LiteMiyu streamed reply, native catalog, preview, and resumed context')
} finally {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
}
