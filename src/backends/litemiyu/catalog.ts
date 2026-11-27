import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { SessionCatalog } from '../../agent/backend.js'
import { isRecord, parseJsonl } from '../shared/jsonl.js'
import { isSessionId, segmentName, sessionsDir } from './history.js'

type SessionRow = Awaited<ReturnType<SessionCatalog['list']>>[number]
type PreviewRow = Awaited<ReturnType<NonNullable<SessionCatalog['preview']>>>[number]

const date = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function includesDirectory(cwd: string, scope?: string): boolean {
  return scope === undefined || (cwd !== '' && resolve(cwd) === resolve(scope))
}

async function loadSummary(dir: string, id: string): Promise<SessionRow | undefined> {
  const session = join(dir, id)
  try {
    const first = join(session, '000000000001.jsonl')
    const input = createReadStream(first, { encoding: 'utf8' })
    const lines = createInterface({ input, crlfDelay: Infinity })
    let header
    try {
      for await (const line of lines) {
        header = parseJsonl(line).records[0]
        break
      }
    } finally {
      lines.close()
      input.destroy()
    }
    if (header?.kind !== 'session.created' || !isRecord(header.body) || header.body.parent != null) return undefined
    const summary: unknown = await readFile(join(session, 'summary.json'), 'utf8').then(JSON.parse).catch(() => undefined)
    const record = isRecord(summary) ? summary : undefined
    const cwd = typeof record?.cwd === 'string' ? record.cwd : typeof header.body.cwd === 'string' ? header.body.cwd : ''
    const name = typeof record?.title === 'string' ? record.title.trim() : ''
    const prompt = typeof record?.preview === 'string' ? record.preview.trim() : ''
    const createdAt = date(header.at) ?? (await stat(first)).mtimeMs
    // LiteMiyu rewrites the summary atomically. A missing summary is normal
    // before the first turn closes, so leave the header visible in that case.
    return {
      id, backendId: 'litemiyu', kind: { kind: 'root' }, cwd, createdAt,
      updatedAt: Math.max(createdAt, date(record?.last_active) ?? 0, (await stat(session)).mtimeMs),
      title: name ? { text: name, source: 'auto' }
        : prompt ? { text: prompt, source: 'prompt' }
        : { text: basename(cwd) || id.slice(-8), source: 'fallback' },
      hasPrompt: true,
      model: typeof header.body.model === 'string' ? header.body.model : undefined,
      bytes: undefined, agentPreset: undefined, label: undefined, branch: undefined, childCount: 0,
    }
  } catch {
    // A missing or unreadable session can disappear while the browser scans.
    return undefined
  }
}

export const liteMiyuCatalog: SessionCatalog = {
  async list(scope) {
    const dir = sessionsDir()
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const ids = entries.filter(entry => entry.isDirectory() && isSessionId(entry.name)).map(entry => entry.name)
    const rows: SessionRow[] = []
    for (let offset = 0; offset < ids.length; offset += 16) {
      const batch = await Promise.all(ids.slice(offset, offset + 16).map(id => loadSummary(dir, id)))
      rows.push(...batch.filter((row): row is SessionRow =>
        row !== undefined && includesDirectory(row.cwd, scope?.allProjects ? undefined : scope?.cwd)))
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  },
  async info(id, cwd) {
    if (!isSessionId(id)) return undefined
    const row = await loadSummary(sessionsDir(), id)
    return row && includesDirectory(row.cwd, cwd) ? row : undefined
  },
  async preview(id, options) {
    if (!isSessionId(id)) return []
    const dir = sessionsDir()
    const row = await loadSummary(dir, id)
    if (!row || !includesDirectory(row.cwd, options?.cwd)) return []
    const limit = options?.limit ?? 16
    if (limit <= 0) return []
    const session = join(dir, id)
    const segments = (await readdir(session)).filter(name => segmentName.test(name)).sort().reverse()
    const newest: PreviewRow[] = []
    for (const segment of segments) {
      const { records } = parseJsonl(await readFile(join(session, segment), 'utf8'))
      for (const record of [...records].reverse()) {
        const role = record.kind === 'message.user' ? 'user' : record.kind === 'message.assistant' ? 'assistant' : undefined
        if (!role || !isRecord(record.body) || !Array.isArray(record.body.blocks)) continue
        const text = record.body.blocks.filter(isRecord)
          .filter(block => block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join('\n').trim()
        if (text) newest.push({ role, text, at: date(record.at) })
        if (newest.length >= limit) return newest.reverse()
      }
    }
    return newest.reverse()
  },
}
