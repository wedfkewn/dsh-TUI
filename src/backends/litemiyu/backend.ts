import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { AgentBackend, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { ModelOption, ModelRef } from '../../agent/capabilities.js'
import type { AgentEvent, AgentEventMeta, ContentBlockView, PermissionRequestView, TurnEndReason } from '../../agent/events.js'
import type { AgentSession, AgentSessionStatus } from '../../agent/session.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import { isRecord, parseJsonl } from '../shared/jsonl.js'
import { imageLimits, stageImages } from './bridge.js'
import { liteMiyuCatalog } from './catalog.js'
import { isSessionId, readHistory } from './history.js'

const runFile = promisify(execFile)
const executable = () => process.env.DSH_TUI_LITEMIYU_BIN || 'litemiyu'
const bridgeFlag = '--dsh-tui-jsonl'

async function bridgeHelp(): Promise<string> {
  try {
    const { stdout } = await runFile(executable(), ['ask', '--help'], { timeout: 3000, windowsHide: true })
    return stdout
  } catch { return '' }
}

function sessionPrefs(host: BackendHost) {
  const dir = host.dataDir
  return {
    lastSession() {
      if (!dir) return undefined
      try {
        const value: unknown = JSON.parse(readFileSync(join(dir, 'prefs.json'), 'utf8'))
        return isRecord(value) && isSessionId(value.lastSession) ? value.lastSession : undefined
      } catch { return undefined }
    },
    setLastSession(id: string) {
      if (dir && isSessionId(id)) writeFileAtomic(dir, 'prefs.json', JSON.stringify({ lastSession: id }))
    },
    touch() {},
    forget() {},
  }
}

async function open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
  let replay = target.kind === 'resume' ? await readHistory(target.sessionId) : undefined
  const help = await bridgeHelp()
  const interactive = help.includes(bridgeFlag)
  const cwd = replay?.cwd ?? target.cwd ?? host.cwd
  const provisionalId = `new-${randomUUID()}`
  let nativeId = target.kind === 'resume' ? target.sessionId : undefined
  let turn = replay?.lastTurn ?? 0
  let seq = replay?.lastSeq ?? 0
  let status: AgentSessionStatus = 'idle'
  let stop: (() => Promise<void>) | undefined
  let answer: ((requestId: string, allow: boolean) => void) | undefined
  const approvals = new Map<string, PermissionRequestView>()
  const listeners = new Set<(events: readonly AgentEvent[], meta: AgentEventMeta) => void>()
  const emit = (events: readonly AgentEvent[], wake: AgentEventMeta['wake'] = 'sync') => {
    for (const listener of listeners) listener(events, { replay: false, wake })
  }

  let activeModel = replay?.model ?? ''
  let selectedModel: string | undefined
  const showModel = (model: string, source: 'user' | 'settings') => {
    if (!model || model === activeModel) return
    activeModel = model
    emit([{ type: 'model.changed', model, source }])
  }
  const listModels = async (): Promise<ModelOption[]> => {
    const { stdout } = await runFile(executable(), ['ask', '--dsh-tui-models'], { cwd, timeout: 12000, windowsHide: true })
    const row = parseJsonl(stdout).records.find(record => record.type === 'models')
    if (!row || !Array.isArray(row.models)) throw new Error('LiteMiyu did not return a model list')
    if (!nativeId && !activeModel && typeof row.default === 'string') showModel(row.default, 'settings')
    return row.models.filter(isRecord).flatMap(model => typeof model.id === 'string' && typeof model.label === 'string'
      ? [{ id: model.id, label: model.label, description: typeof model.description === 'string' ? model.description : undefined }] : [])
  }
  const modelControls = {
    list: listModels,
    current: (): ModelRef => ({ model: activeModel }),
    async set(ref: ModelRef) {
      let choices: ModelOption[]
      try { choices = await listModels() } catch {
        return { kind: 'refused', reason: '无法读取 LiteMiyu 模型列表' } as const
      }
      if (status !== 'idle') return { kind: 'refused', reason: '请等待 LiteMiyu 完成当前回复' } as const
      if (!choices.some(model => model.id === ref.model)) {
        return { kind: 'refused', reason: `LiteMiyu 模型不可用：${ref.model}` } as const
      }
      selectedModel = ref.model
      emit([{ type: 'notice', level: 'info', text: `已选择 ${ref.model}，下一条消息将切换模型` }])
      return { kind: 'switched' } as const
    },
  }

  return {
    ref: { backendId: 'litemiyu', get sessionId() { return nativeId ?? provisionalId } },
    cwd,
    get status() { return status },
    capabilities: {
      native: {},
      ...(interactive && help.includes('--dsh-tui-models') ? { models: modelControls } : {}),
      ...(interactive ? {
        images: { limits: imageLimits },
        permissions: {
          pending: () => [...approvals.values()],
          respond(requestId, decision) {
            if (decision.kind === 'allow-once' || decision.kind === 'reject') answer?.(requestId, decision.kind === 'allow-once')
          },
        },
      } : {}),
    },
    history: async () => {
      if (replay && turn === replay.lastTurn) {
        const events = replay.events
        replay = undefined
        return events
      }
      replay = undefined
      return nativeId ? (await readHistory(nativeId)).events : []
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async submit(input, placement) {
      if (status !== 'idle' || placement === 'steer') return { accepted: false, reason: 'LiteMiyu is busy or unavailable' }
      const images = input.images ?? []
      const imageBlocks = input.blocks?.filter(block => block.type === 'image').length
      if ((!interactive && images.length > 0) ||
        input.blocks?.some(block => block.type !== 'text' && block.type !== 'image') ||
        (imageBlocks !== undefined && imageBlocks !== images.length)) {
        return { accepted: false, reason: 'This LiteMiyu submission has an unsupported attachment' }
      }
      let staged
      if (images.length) {
        try { staged = await stageImages(images) } catch {
          return { accepted: false, reason: 'Could not prepare the LiteMiyu image attachment' }
        }
        if (status !== 'idle') {
          await staged.cleanup().catch(() => undefined)
          return { accepted: false, dropped: true, reason: 'LiteMiyu is busy or unavailable' }
        }
      }
      replay = undefined
      const blocks = input.blocks?.filter(block => block.type === 'text')
      const prompt = blocks?.map(block => block.text ?? '').join('\n') || input.text
      const args = ['ask', '--format', 'jsonl']
      if (interactive) args.push(bridgeFlag)
      const requestedModel = selectedModel
      selectedModel = undefined
      if (requestedModel) args.push('--model', requestedModel)
      let modelConfirmed = false
      if (nativeId) args.push('--session', nativeId)
      const child = spawn(executable(), args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      // If the child exits before stdin is consumed, close/error still owns the turn.
      child.stdin.on('error', () => {})
      const sent = new Set<string>()
      answer = (request_id, allow) => {
        if (!approvals.has(request_id) || sent.has(request_id) || !child.stdin.writable) return
        sent.add(request_id)
        child.stdin.write(JSON.stringify({ request_id, allow }) + '\n')
      }
      status = 'running'
      const position = ++turn
      const attemptId = `litemiyu-${provisionalId}-${position}`
      let text = ''
      let thinking = ''
      let reportedExit: number | undefined
      let detail: string | undefined
      let stopped = false
      let usage: Extract<AgentEvent, { type: 'turn.end' }>['usage']
      const at = Date.now()
      emit([
        { type: 'pending.changed', items: [], claimed: [input.clientMessageId] },
        { type: 'turn.start', turn: position, origin: 'user', userMessageId: input.clientMessageId, time: at },
        { type: 'user.message', id: input.clientMessageId, anchor: input.clientMessageId, seq: ++seq, turn: position, time: at, source: 'user', text: input.text, blocks: blocks ?? [{ type: 'text', text: input.text }], images },
        { type: 'step.start', turn: position, step: 1 },
        { type: 'assistant.attempt.start', attemptId, turn: position, step: 1 },
      ])
      lines.on('line', line => {
        const row = parseJsonl(line).records[0]
        if (!row) return
        const time = Date.now()
        if (row.type === 'model.selected' && requestedModel && typeof row.reference === 'string') {
          modelConfirmed = true
          showModel(row.reference, 'user')
        } else if (row.type === 'model.active') {
          const model = typeof row.reference === 'string' ? row.reference : typeof row.model === 'string' ? row.model : ''
          showModel(model, 'settings')
        } else if (row.type === 'session' && isSessionId(row.session) && (!nativeId || nativeId === row.session)) {
          nativeId = row.session
          try { sessionPrefs(host).setLastSession(nativeId) } catch { host.debug('Could not remember the LiteMiyu session') }
        } else if ((row.type === 'text' || row.type === 'thinking') && typeof row.text === 'string') {
          const reasoning = row.type === 'thinking'
          if (reasoning) thinking += row.text
          else text += row.text
          emit([{ type: 'assistant.delta', attemptId, index: reasoning ? 0 : 1, time, delta: { kind: reasoning ? 'reasoning' : 'text', text: row.text } }], 'frame')
        } else if (interactive && row.type === 'approval.request' && typeof row.request_id === 'string' && !approvals.has(row.request_id)) {
          const detail = isRecord(row.detail) ? row.detail : undefined
          const request: PermissionRequestView = {
            requestId: row.request_id,
            toolName: typeof detail?.tool === 'string' ? detail.tool : typeof row.access === 'string' ? row.access : 'LiteMiyu',
            callId: typeof row.call_id === 'string' ? row.call_id : undefined,
            title: typeof detail?.title === 'string' ? detail.title : undefined,
            command: typeof detail?.command === 'string' ? detail.command : undefined,
            description: detail ? JSON.stringify(detail) : undefined,
            defaultToNo: true,
            suppressAlwaysAllow: true,
            options: [{ id: 'reject', kind: 'reject' }, { id: 'once', kind: 'allow-once' }],
          }
          approvals.set(request.requestId, request)
          emit([{ type: 'permission.request', request }])
        } else if (interactive && row.type === 'approval.settled' && typeof row.request_id === 'string' && approvals.delete(row.request_id)) {
          emit([{ type: 'permission.settled', requestId: row.request_id, outcome: row.allowed === true ? 'allow-once' : 'rejected' }])
        } else if (row.type === 'step' && typeof row.id === 'string' && typeof row.tool === 'string') {
          emit([{ type: 'tool.call', seq: ++seq, turn: position, step: 1, callId: row.id, name: row.tool, argsJson: '{}', time,
            presentation: { card: 'generic', title: typeof row.title === 'string' ? row.title : row.tool } }])
        } else if (row.type === 'step.done' && typeof row.id === 'string') {
          const summary = typeof row.summary === 'string' ? row.summary : ''
          emit([{ type: 'tool.result', seq: ++seq, turn: position, step: 1, callId: row.id, isError: row.ok !== true, time, content: [], text: summary,
            ...(summary ? { presentation: { card: 'generic', content: [{ type: 'text', text: summary }] } } : {}) }])
        } else if (row.type === 'warning' && typeof row.message === 'string') {
          emit([{ type: 'notice', level: 'warning', text: row.message }])
        } else if (row.type === 'turn.ended') {
          if (typeof row.text === 'string') text = row.text
          if (isRecord(row.error) && typeof row.error.message === 'string') detail = row.error.message
          if (isRecord(row.usage)) {
            const { input, output, cache_read, cache_write } = row.usage
            usage = {
              input: typeof input === 'number' ? input : undefined,
              output: typeof output === 'number' ? output : undefined,
              cacheRead: typeof cache_read === 'number' ? cache_read : undefined,
              cacheWrite: typeof cache_write === 'number' ? cache_write : undefined,
            }
          }
        } else if (row.type === 'done' && typeof row.exit === 'number') {
          reportedExit = row.exit
          if (typeof row.reason === 'string') detail ??= row.reason
        }
      })
      child.once('error', error => { detail = error.message })
      const finished = new Promise<void>(resolve => child.once('close', code => {
        lines.close()
        stop = undefined
        answer = undefined
        const cancelled = [...approvals.keys()].map(requestId =>
          ({ type: 'permission.settled' as const, requestId, outcome: 'cancelled' as const }))
        approvals.clear()
        if (status !== 'disposed') {
          status = 'idle'
          const time = Date.now()
          const blocks: ContentBlockView[] = []
          if (thinking) blocks.push({ type: 'reasoning', text: thinking })
          if (text) blocks.push({ type: 'text', text })
          const exit = reportedExit ?? code
          const reason: TurnEndReason = stopped ? { kind: 'interrupted' }
            : exit === 0 ? { kind: 'completed' }
            : exit === 4 ? { kind: 'blocked', detail }
            : { kind: 'error', message: detail ?? `LiteMiyu exited (${exit ?? 'signal'})` }
          emit([
            ...cancelled,
            ...(requestedModel && !modelConfirmed && !stopped
              ? [{ type: 'notice' as const, level: 'error' as const, text: `未能切换 LiteMiyu 模型 ${requestedModel}：${detail ?? '请重新选择模型'}` }] : []),
            ...(blocks.length ? [{ type: 'assistant.message' as const, seq: ++seq, anchor: attemptId, attemptId, turn: position, step: 1, time, blocks, canonical: true }] : []),
            { type: 'assistant.attempt.end', attemptId, outcome: blocks.length ? 'committed' : 'aborted' },
            { type: 'step.end', turn: position, step: 1 },
            { type: 'turn.end', turn: position, reason, time, usage },
          ])
        }
        void (staged?.cleanup() ?? Promise.resolve()).catch(() => undefined).then(resolve)
      }))
      stop = async () => {
        if (!stopped) {
          stopped = true
          child.kill('SIGINT')
          const fallback = setTimeout(() => child.kill('SIGKILL'), 3000)
          fallback.unref()
          try { await finished } finally { clearTimeout(fallback) }
        } else {
          await finished
        }
      }
      if (interactive) child.stdin.write(JSON.stringify({ text: prompt, images: staged?.paths ?? [] }) + '\n')
      else child.stdin.end(prompt)
      return { accepted: true }
    },
    async cancel() {
      await stop?.()
      return { stillQueued: [], outcome: 'confirmed' }
    },
    async dispose() {
      status = 'disposed'
      listeners.clear()
      await stop?.()
    },
  }
}

export const liteMiyuBackend: AgentBackend = {
  id: 'litemiyu',
  descriptor: { label: 'LiteMiyu' },
  async detect() {
    try {
      const { stdout } = await runFile(executable(), ['--version'], { timeout: 3000, windowsHide: true })
      const version = /^litemiyu\s+(\S+)/i.exec(stdout.trim())?.[1]
      if (version) return { installed: true, version, auth: 'unknown' }
    } catch { /* The picker shows the dependency hint. */ }
    return { installed: false, hint: 'Install LiteMiyu and put litemiyu on PATH (https://github.com/miyu-agent/litemiyu)' }
  },
  catalog: liteMiyuCatalog,
  launch: { sessionPrefs, resumeCommand: id => `dsh-tui --backend litemiyu --resume ${id}` },
  open,
}
