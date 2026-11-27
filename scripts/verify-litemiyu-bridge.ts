// Build/apply compat/litemiyu first, then set DSH_TUI_LITEMIYU_BIN.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../src/agent/events.js'
import { liteMiyuBackend as backend } from '../src/backends/litemiyu/index.js'

const cwd = await mkdtemp(join(tmpdir(), 'dsh-litemiyu-bridge-test-'))
const project = join(cwd, 'project')
const fixture = join(project, 'approval-fixture')
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6n0AAAAASUVORK5CYII=', 'base64')
let sawImage = false
const server = createServer(async (request, response) => {
  let raw = ''
  for await (const chunk of request) raw += chunk
  const { messages } = JSON.parse(raw) as { messages: { role: string }[] }
  sawImage ||= raw.includes('data:image/png;base64,')
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (delta: object, finishReason: string | null = null) => response.write(
    `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'm1',
      choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
  )
  if (messages.some(message => message.role === 'tool')) {
    send({ role: 'assistant', content: 'Fixture finished' })
    send({}, 'stop')
  } else {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function',
      function: { name: 'shell', arguments: JSON.stringify({ command: `git -C ${project} clean -f -- approval-fixture`, description: 'Remove test fixture' }) } }] })
    send({}, 'tool_calls')
  }
  response.end('data: [DONE]\n\n')
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

process.env.LITEMIYU_HOME = cwd
delete process.env.GIT_CONFIG_COUNT
process.env.LITEMIYU_CATALOG_UPDATE = 'false'
process.env.DSH_TUI_VERIFY_LITEMIYU_KEY = 'fixture-key'
const host = { cwd: project, locale: () => 'en' as const, debug() {}, warn() {} }

try {
  await mkdir(join(cwd, 'config'))
  await mkdir(project)
  execFileSync('git', ['init', '--quiet', project])
  const { port } = server.address() as AddressInfo
  await writeFile(join(cwd, 'config', 'config.toml'), `
[providers.fake]
driver = "openai-chat"
base_url = "http://127.0.0.1:${port}/v1"
key = { env = "DSH_TUI_VERIFY_LITEMIYU_KEY" }
[providers.fake.models.m1]
inputs = ["text", "image"]
[models]
chat = "fake/m1"
`)
  for (const allow of [false, true]) {
    writeFileSync(fixture, 'disposable test data')
    const session = await backend.open({ kind: 'create', cwd: project }, host)
    const permissions = session.capabilities.permissions
    assert.ok(permissions && session.capabilities.images, 'the bridge-enabled LiteMiyu binary is required')
    const events: AgentEvent[] = []
    const done = new Promise<void>((resolve, reject) => {
      session.subscribe(batch => {
        for (const event of batch) {
          events.push(event)
          if (event.type === 'permission.request') {
            try {
              assert.equal(existsSync(fixture), true)
              assert.match(event.request.command ?? '', /approval-fixture/)
              assert.equal(event.request.defaultToNo, true)
              assert.deepEqual(event.request.options.map(option => option.kind), ['reject', 'allow-once'])
              permissions.respond('unrelated-request', { kind: 'allow-once' })
              permissions.respond(event.request.requestId, { kind: allow ? 'allow-once' : 'reject' })
            } catch (error) { reject(error) }
          }
          if (event.type === 'turn.end') resolve()
        }
      })
    })
    const signal = AbortSignal.timeout(10000)
    const timeout = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    try {
      assert.equal((await session.submit({
        text: 'Check the fixture',
        clientMessageId: 'fixture',
        ...(allow ? { images: [{ id: 'image', width: 1, height: 1, mediaType: 'image/png', read: async () => image }] } : {}),
      }, 'turn')).accepted, true)
      await Promise.race([done, timeout])
      assert.equal(events.filter(event => event.type === 'permission.request').length, 1, JSON.stringify(events))
      assert.ok(events.some(event => event.type === 'permission.settled' && event.outcome === (allow ? 'allow-once' : 'rejected')))
      assert.equal(existsSync(fixture), !allow, JSON.stringify(events))
      assert.deepEqual(permissions.pending(), [])
    } finally {
      await session.dispose()
    }
  }
  assert.equal(sawImage, true)
  console.log('PASS LiteMiyu image delivery and per-request reject/allow-once')
} finally {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(cwd, { recursive: true, force: true })
}
