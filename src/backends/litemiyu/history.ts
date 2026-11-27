import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { AgentEvent } from '../../agent/events.js'
import { isRecord, parseJsonl } from '../shared/jsonl.js'

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
}

export function sessionsDir(): string {
  const xdg = process.env.XDG_DATA_HOME
  const home = process.env.LITEMIYU_HOME
  const data = home ? join(home, 'data') : join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share'), 'litemiyu')
  return join(data, 'sessions')
}

export const segmentName = /^\d{12}\.jsonl$/

export async function readHistory(id: string) {
  if (!isSessionId(id)) throw new Error('Expected a full LiteMiyu session UUID')
  const dir = join(sessionsDir(), id)
  const files = (await readdir(dir)).filter(name => segmentName.test(name)).sort()
  const events: AgentEvent[] = []
  let cwd: string | undefined
  let model = ''
  let lastTurn = 0
  let lastSeq = 0
  for (const file of files) {
    const { records } = parseJsonl(await readFile(join(dir, file), 'utf8'))
    for (const row of records) {
      if (!isRecord(row.body) || typeof row.seq !== 'number') continue
      const seq = row.seq
      const turn = typeof row.turn === 'number' ? row.turn : undefined
      lastTurn = Math.max(lastTurn, turn ?? 0)
      lastSeq = Math.max(lastSeq, seq)
      const time = typeof row.at === 'string' ? Date.parse(row.at) || 0 : 0
      const anchor = String(seq)
      if (row.kind === 'session.created' && typeof row.body.cwd === 'string') {
        cwd = row.body.cwd
        model = typeof row.body.model === 'string' ? row.body.model : ''
        events.push({ type: 'session.ready', sessionId: id, cwd, model })
      }
      if (row.kind === 'session.policy_changed' && typeof row.body.model === 'string') {
        model = row.body.model
        events.push({ type: 'model.changed', model, source: 'resume' })
      }
      if (row.kind === 'turn.started' && typeof row.body.cwd === 'string') cwd = row.body.cwd
      if (row.kind !== 'message.user' && row.kind !== 'message.assistant') continue
      const blocks = (Array.isArray(row.body.blocks) ? row.body.blocks : []).filter(isRecord).flatMap(block =>
        (block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string'
          ? [{ type: block.type, text: block.text }] : [])
      if (blocks.length === 0) continue
      if (row.kind === 'message.user') {
        events.push({ type: 'user.message', id: anchor, anchor, seq, turn, time, source: 'user', blocks, text: blocks.map(b => b.text).join('\n') })
      } else {
        events.push({ type: 'assistant.message', anchor, attemptId: anchor, seq, turn, time, blocks, canonical: true })
      }
    }
  }
  if (cwd === undefined) throw new Error('LiteMiyu session creation record is missing')
  return { cwd, events, lastTurn, lastSeq, model }
}
