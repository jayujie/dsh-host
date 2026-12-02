import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { hostRecord, isHostRecord } from './host-identity.mjs'
import { EXTERNAL_ENGINE_IDS, engineLabel } from './external-engines.mjs'

const execFileAsync = promisify(execFile)

export const HANDOFF_RECORD = hostRecord('handoff')
export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000
export const MIN_HANDOFF_TOKEN_CAP = 2_000
export const MAX_HANDOFF_TOKEN_CAP = 64_000

const ALL_AGENT_IDS = new Set([...EXTERNAL_ENGINE_IDS, 'deepseek-harness'])

// Mirror native-session-driver DSH environment provenance filter plus internal handoff/collaboration notes.
const IGNORED_USER_SOURCES = new Set([
  'runtime-context',
  'agent-instructions',
  'skill-catalog',
  'skill-invocation',
  'time-context',
  'tool-registry',
  'dsh-host-handoff',
  'dsh-host-collaboration',
])

const READ_ONLY_TOOL_NAMES = new Set([
  'Read', 'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'Grep', 'grep', 'grep_search', 'Glob', 'glob', 'find_by_name', 'list_dir', 'LS', 'ls',
])

const FILE_EDIT_TOOL_NAMES = new Set([
  'Edit', 'edit', 'edit_file', 'MultiEdit', 'Write', 'write', 'write_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'fileChange', 'apply_patch',
])

const SHELL_TOOL_NAMES = new Set([
  'Bash', 'bash', 'PowerShell', 'pwsh', 'exec_command', 'commandExecution', 'run_command',
])

const CLAUDE_AT_FILE_RE = /(?<=^|[^A-Za-z0-9._%+-]|\\[nrt"])@(?=(?:\\?"(?:[^"\\]|\\.)+\\?")|(?:(?:\.\.?[\\/]|\/|[A-Za-z]:[\\/])[^\s"'<>()[\]{},;]+)|(?:[^\s"'<>()[\]{},;@/\\]+[\\/][^\s"'<>()[\]{},;@/\\]+[\\/][^\s"'<>()[\]{},;@]+)|(?:[^\s"'<>()[\]{},;@/\\]+(?:[\\/][^\s"'<>()[\]{},;@/\\]+)*\.[A-Za-z0-9]{1,12}(?:#L\d+(?:-\d+)?|:\d+(?:-\d+)?)?(?=$|[\s"'<>()[\]{},;，。；：、！？（）【】]|\\[nrt"\\])))/gu

const TRANSIENT_ERROR_CODES = new Set([
  'HOST_REQUEST_TIMEOUT',
  'HOST_CONNECTION_CLOSED',
  'HOST_CONNECTION_FAILED',
  'HOST_DRIVER_UNLOADED',
  -32072,
])

const TRANSIENT_ERROR_RE = /\b(disconnected|timeout|timed out|econnrefused|econnreset|etimedout|epipe|network|502|503|504|rate limit|overloaded|already has an active)\b/iu

const MISSING_THREAD_RE = /\b(no conversation found|thread(?:\s+[^\n.]{0,40})?\s+not found|session(?:\s+[^\n.]{0,40})?\s+not found|unknown thread|unknown session|thread(?:\s+[^\n.]{0,40})?\s+does not exist|session(?:\s+[^\n.]{0,40})?\s+does not exist|cannot be resumed|unable to resume|invalid session id|rollout not found)\b/iu

/**
 * True only when an upstream error definitively proves the native thread/session
 * no longer exists or cannot be resumed (never true for disconnects, timeouts, or 5xx).
 */
export function isMissingNativeThreadError(error) {
  if (!error) return false
  if (TRANSIENT_ERROR_CODES.has(error.code)) return false
  const message = typeof error.message === 'string' ? error.message : String(error)
  if (!message || TRANSIENT_ERROR_RE.test(message)) return false
  return MISSING_THREAD_RE.test(message)
}

export function handoffAgentLabel(agentId) {
  if (agentId === 'deepseek-harness') return 'DSH'
  if (EXTERNAL_ENGINE_IDS.includes(agentId)) return engineLabel(agentId)
  return String(agentId ?? 'unknown')
}

export function clampHandoffTokenBudget(value) {
  const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isFinite(numeric)) return DEFAULT_HANDOFF_TOKEN_CAP
  return Math.max(MIN_HANDOFF_TOKEN_CAP, Math.min(MAX_HANDOFF_TOKEN_CAP, Math.floor(numeric)))
}

export function estimateHandoffTokens(value) {
  if (!value) return 0
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x2e80) cjk++
  return Math.ceil((text.length - cjk) / 4 + cjk / 1.5)
}

function sliceSafeUtf16(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text ?? ''
  if (maxChars <= 0) return ''
  let end = maxChars
  if (end > 0 && end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function clipText(text, maxChars, suffix = '…') {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  if (maxChars <= suffix.length) return sliceSafeUtf16(trimmed, maxChars)
  return sliceSafeUtf16(trimmed, maxChars - suffix.length).trimEnd() + suffix
}

function clipTextByTokens(text, maxTokens, suffix = '\n…[truncated]') {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  if (!trimmed || estimateHandoffTokens(trimmed) <= maxTokens) return trimmed
  if (maxTokens <= 8) return ''
  let lo = 0
  let hi = trimmed.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const candidate = sliceSafeUtf16(trimmed, mid).trimEnd() + suffix
    if (estimateHandoffTokens(candidate) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? sliceSafeUtf16(trimmed, lo).trimEnd() + suffix : ''
}

function cleanPromptText(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function sanitizeForTarget(text, targetAgent) {
  if (typeof text !== 'string' || !text) return ''
  if (targetAgent === 'claude-code' && text.includes('@')) {
    return text.replace(CLAUDE_AT_FILE_RE, '')
  }
  return text
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text)
    } else if (block.type === 'image') {
      const label = block.path ?? block.name ?? block.attachmentId ?? 'image'
      parts.push(`[attached image: ${label}]`)
    }
  }
  return parts.join('\n')
}

function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try { return JSON.parse(raw) } catch { return undefined }
}

function summarizeToolAction(name, rawArgs, resultText, isError, metaItem) {
  const args = safeJsonParse(rawArgs) ?? {}
  const toolName = String(name || metaItem?.toolName || metaItem?.tool || metaItem?.type || 'tool')
  const statusTag = isError ? 'FAILED' : 'ok'

  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    const target = args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.TargetFile ?? args.pattern ?? args.Query ?? args.directory ?? args.SearchPath ?? ''
    return {
      kind: 'tool-read',
      toolName,
      target: clipText(String(target || toolName), 160),
      isError: Boolean(isError),
      text: isError
        ? `${toolName}(${clipText(String(target || ''), 120)}) -> FAILED: ${clipText(resultText, 240)}`
        : `${toolName}(${clipText(String(target || ''), 120)})`,
    }
  }

  if (FILE_EDIT_TOOL_NAMES.has(toolName)) {
    const paths = []
    if (Array.isArray(args.changes)) {
      for (const change of args.changes) {
        if (typeof change?.path === 'string' && change.path) paths.push(change.path)
      }
    } else if (Array.isArray(metaItem?.changes)) {
      for (const change of metaItem.changes) {
        if (typeof change?.path === 'string' && change.path) paths.push(change.path)
      }
    }
    const single = args.file_path ?? args.path ?? args.Path ?? args.TargetFile ?? args.target_file
    if (typeof single === 'string' && single) paths.push(single)
    const target = paths.length > 0 ? [...new Set(paths)].slice(0, 6).join(', ') : '(workspace file)'
    const suffix = isError && resultText ? `: ${clipText(resultText, 280)}` : ''
    return {
      kind: 'tool',
      toolName,
      isError: Boolean(isError),
      text: `File edit [${toolName}] ${target} -> ${statusTag}${suffix}`,
    }
  }

  if (SHELL_TOOL_NAMES.has(toolName)) {
    const cmd = clipText(String(args.command ?? args.CommandLine ?? args.cmd ?? metaItem?.command ?? '').replace(/\s+/g, ' '), 220)
    const exitInfo = Number.isInteger(metaItem?.exitCode) ? ` (exit ${metaItem.exitCode})` : ''
    const snippet = resultText ? clipText(resultText.replace(/\s+\n/g, '\n'), isError ? 420 : 220) : ''
    return {
      kind: 'tool',
      toolName,
      isError: Boolean(isError),
      text: `Command \`${cmd || toolName}\`${exitInfo} -> ${statusTag}${snippet ? `\n  Output: ${snippet.replace(/\n/g, '\n  ')}` : ''}`,
    }
  }

  const argSummary = typeof rawArgs === 'string'
    ? clipText(rawArgs.replace(/\s+/g, ' '), 180)
    : clipText(JSON.stringify(args), 180)
  const outSummary = resultText ? clipText(resultText.replace(/\s+\n/g, '\n'), isError ? 360 : 220) : ''
  return {
    kind: 'tool',
    toolName,
    isError: Boolean(isError),
    text: `Tool ${toolName}(${argSummary}) -> ${statusTag}${outSummary ? `: ${outSummary}` : ''}`,
  }
}

/** Validate a persisted `plugin:dsh-host/handoff` event payload. */
export function parseHandoffRecord(event) {
  if (!event || event.ignorable !== true || !isHostRecord(event.type, 'handoff')) return undefined
  const data = event.data
  if (!data || data.version !== 1
    || typeof data.handoffId !== 'string' || !data.handoffId
    || !['pending', 'delivered', 'cancelled'].includes(data.phase)
    || !ALL_AGENT_IDS.has(data.fromAgent)
    || !ALL_AGENT_IDS.has(data.toAgent)) return undefined
  return { ...data, seq: event.seq }
}

/** Return the latest resolved state of the most recent handoff record in the session. */
export function latestHandoffRecord(session) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const parsed = parseHandoffRecord(events[i])
    if (parsed) return parsed
  }
  return undefined
}

/** Return the active pending handoff if it targets `targetAgent` (or any target when omitted). */
export function latestPendingHandoff(session, targetAgent) {
  const latest = latestHandoffRecord(session)
  if (!latest || latest.phase !== 'pending') return undefined
  if (targetAgent !== undefined && latest.toAgent !== targetAgent) return undefined
  return latest
}

/** Whether this session has ever executed a delivered cross-agent handoff. */
export function hasDeliveredHandoff(session) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const parsed = parseHandoffRecord(events[i])
    if (parsed?.phase === 'delivered') return true
  }
  return false
}

/** Return the latest committed external thread mapping (owned by this session) for any or a specific harness. */
export function latestOwnedExternalThread(session, { harnessId } = {}) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.ignorable !== true || !isHostRecord(event.type, 'thread')) continue
    const data = event.data
    if (!data || data.version !== 1 || !EXTERNAL_ENGINE_IDS.includes(data.harnessId)) continue
    if (data.sessionId !== undefined && session?.id && data.sessionId !== session.id) continue
    if (harnessId !== undefined && data.harnessId !== harnessId) continue
    return data
  }
  return undefined
}

/**
 * Extract a normalized, agent-neutral timeline from the session event log.
 * Anchors at the latest completed compaction summary when present while still
 * preserving the original human request as an explicit anchor.
 */
export function extractCanonicalTimeline(session, { beforeSeq } = {}) {
  const rawEvents = session?.snapshotEvents?.() ?? []
  const events = Number.isSafeInteger(beforeSeq)
    ? rawEvents.filter(event => !Number.isSafeInteger(event?.seq) || event.seq < beforeSeq)
    : rawEvents

  let firstUserRequest
  let latestCompaction
  const nativeMessages = new Map()
  const toolCalls = new Map()

  // First pass: find the initial human request, latest compaction summary, and fold native-message revisions.
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event || typeof event !== 'object') continue
    if (event.type === 'user/message' && !firstUserRequest) {
      const sourceKind = event.data?.source?.kind
      if (sourceKind === 'user') {
        const text = cleanPromptText(extractTextBlocks(event.data?.content))
        if (text) firstUserRequest = { seq: event.seq ?? i, text }
      }
    }
    if (event.ignorable === true && isHostRecord(event.type, 'compaction') && event.data?.phase === 'completed') {
      const summary = typeof event.data.summary === 'string' ? cleanPromptText(event.data.summary) : ''
      if (summary) {
        latestCompaction = {
          seq: event.seq ?? i,
          harnessId: event.data.harnessId,
          summary,
        }
      }
    }
    if (event.ignorable === true && isHostRecord(event.type, 'native-message') && event.data?.version === 1) {
      const d = event.data
      if (typeof d.threadId === 'string' && typeof d.hostTurnId === 'string' && typeof d.itemId === 'string'
        && Number.isSafeInteger(d.revision) && typeof d.text === 'string') {
        const key = JSON.stringify([d.harnessId ?? '', d.threadId, d.hostTurnId, d.itemId])
        const prev = nativeMessages.get(key)
        if (!prev || d.revision > prev.revision) {
          nativeMessages.set(key, {
            seq: prev?.seq ?? (event.seq ?? i),
            revision: d.revision,
            harnessId: d.harnessId,
            text: d.append === true ? (prev?.text ?? '') + d.text : d.text,
            suppressed: d.suppressed === true,
          })
        }
      }
    }
  }

  const startSeq = latestCompaction ? latestCompaction.seq : -1
  const items = []
  const assistantTextsNormalized = new Set()
  const normalizeForDedupe = text => text.replace(/\s+/gu, ' ').trim()

  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event || typeof event !== 'object') continue
    const seq = event.seq ?? i

    // Always index tool-calls even before compaction so paired results after compaction can resolve names.
    if (event.type === 'assistant/message') {
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      for (const block of blocks) {
        if (block?.type === 'tool-call' && typeof block.id === 'string') {
          toolCalls.set(block.id, { name: block.name, arguments: block.arguments })
        }
      }
    } else if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      if (!toolCalls.has(event.data.callId)) {
        toolCalls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments })
      }
    }

    if (seq <= startSeq) continue

    if (event.type === 'user/message') {
      const sourceKind = event.data?.source?.kind
      if (IGNORED_USER_SOURCES.has(sourceKind)) continue
      const text = cleanPromptText(extractTextBlocks(event.data?.content))
      if (!text) continue
      items.push({ seq, kind: 'user', text })
      continue
    }

    if (event.type === 'assistant/message') {
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      const textParts = []
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text)
        }
      }
      const text = cleanPromptText(textParts.join('\n'))
      if (!text) continue
      assistantTextsNormalized.add(normalizeForDedupe(text))
      const provider = event.data?.message?.source?.provider
      items.push({ seq, kind: 'assistant', provider, interrupted: event.data?.interrupted === true, text })
      continue
    }

    if (event.ignorable === true && isHostRecord(event.type, 'turn-failure') && event.data?.failure) {
      const failure = event.data.failure
      const engine = event.data.harnessId ? handoffAgentLabel(event.data.harnessId) : 'previous engine'
      const code = typeof failure.code === 'string' && failure.code ? failure.code : 'HOST_TURN_FAILED'
      const msg = typeof failure.message === 'string' && failure.message.trim() ? clipText(failure.message.trim(), 280) : 'Turn failed'
      items.push({
        seq,
        kind: 'failure',
        text: `[Previous turn on ${engine} failed (${code}): ${msg}]`,
      })
      continue
    }

    if (event.type === 'tool/result') {
      const msg = event.data?.message
      const callId = msg?.toolCallId ?? msg?.callId ?? msg?.source?.callId
      const call = typeof callId === 'string' ? toolCalls.get(callId) : undefined
      const metaItem = event.data?.meta?.dshHost?.item
      const resultText = cleanPromptText(extractTextBlocks(msg?.content))
      const summary = summarizeToolAction(call?.name, call?.arguments, resultText, msg?.isError === true, metaItem)
      items.push({ seq, ...summary })
      continue
    }

    if (event.ignorable === true && isHostRecord(event.type, 'handoff')) {
      const parsed = parseHandoffRecord(event)
      if (parsed?.phase === 'delivered') {
        items.push({
          seq,
          kind: 'handoff',
          text: `[Agent switched: ${handoffAgentLabel(parsed.fromAgent)} -> ${handoffAgentLabel(parsed.toAgent)}]`,
        })
      }
    }
  }

  // Merge non-duplicate autonomous native replies (e.g. synced replies after compaction boundary).
  for (const entry of nativeMessages.values()) {
    if (entry.suppressed || entry.seq <= startSeq) continue
    const text = cleanPromptText(entry.text)
    if (!text) continue
    const norm = normalizeForDedupe(text)
    if (assistantTextsNormalized.has(norm)) continue
    items.push({ seq: entry.seq, kind: 'assistant', provider: entry.harnessId, text })
  }

  items.sort((a, b) => a.seq - b.seq)

  // Collapse runs of consecutive successful read-only tool actions into one compact line.
  const compacted = []
  let readBatch = []
  const flushReadBatch = () => {
    if (readBatch.length === 0) return
    if (readBatch.length === 1) {
      compacted.push({ seq: readBatch[0].seq, kind: 'tool', text: `Inspected: ${readBatch[0].text}` })
    } else {
      const uniqueTargets = [...new Set(readBatch.map(item => `${item.toolName}(${item.target})`))]
      const shown = uniqueTargets.slice(0, 8)
      const extra = uniqueTargets.length - shown.length
      compacted.push({
        seq: readBatch.at(-1).seq,
        kind: 'tool',
        text: `Inspected (${readBatch.length} read-only calls): ${shown.join(', ')}${extra > 0 ? ` (+${extra} more)` : ''}`,
      })
    }
    readBatch = []
  }

  for (const item of items) {
    if (item.kind === 'tool-read' && !item.isError) {
      readBatch.push(item)
      continue
    }
    flushReadBatch()
    compacted.push(item)
  }
  flushReadBatch()

  return {
    firstUserRequest,
    latestCompaction,
    items: compacted,
  }
}

function formatTimelineItem(item, maxItemTokens) {
  const prefix = item.kind === 'user'
    ? 'User: '
    : item.kind === 'assistant'
      ? (item.interrupted ? 'Assistant (interrupted): ' : 'Assistant: ')
      : item.kind === 'handoff' || item.kind === 'failure'
        ? 'System: '
        : 'Tool: '
  const body = clipTextByTokens(item.text, Math.max(40, maxItemTokens - 8))
  return `${prefix}${body}`
}

/**
 * Paginated, strictly read-only history reader for the current session's canonical timeline.
 * Mirrors t3code's `t3_thread_read` on-demand recall pattern when handoff context is budgeted.
 */
export function readHandoffHistoryPage(session, { offset = 0, limit = 20, query } = {}) {
  const timeline = extractCanonicalTimeline(session)
  const rawQuery = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const filtered = rawQuery
    ? timeline.items.filter(item => item.text.toLowerCase().includes(rawQuery))
    : timeline.items
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.min(filtered.length, Math.floor(offset))) : 0
  const slice = filtered.slice(safeOffset, safeOffset + safeLimit)
  return {
    total: filtered.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + slice.length < filtered.length,
    ...(timeline.firstUserRequest ? { originalRequest: clipText(timeline.firstUserRequest.text, 600) } : {}),
    ...(timeline.latestCompaction ? { compactionSummary: clipText(timeline.latestCompaction.summary, 2400) } : {}),
    items: slice.map((item, idx) => ({
      index: safeOffset + idx,
      kind: item.kind,
      ...(item.interrupted ? { interrupted: true } : {}),
      text: clipText(item.text, 1200),
    })),
  }
}

/**
 * Recompose prior session history into a bounded, structured handoff prelude
 * suitable for the first turn of a newly created target Agent thread.
 */
export function composeAgentHandoff(session, {
  fromAgent,
  toAgent,
  reason = 'agent-switch',
  cwd,
  tokenBudget = DEFAULT_HANDOFF_TOKEN_CAP,
  workspaceStatus,
  beforeSeq,
  includeHistoryToolHint = true,
} = {}) {
  const budget = clampHandoffTokenBudget(tokenBudget)
  const timeline = extractCanonicalTimeline(session, { beforeSeq })
  const fromLabel = handoffAgentLabel(fromAgent)
  const toLabel = handoffAgentLabel(toAgent)
  const sameEngine = fromAgent && toAgent && fromAgent === toAgent
  const headline = sameEngine
    ? reason === 'resume-fallback'
      ? `[Session Recovery Handoff] The previous native ${toLabel} thread could not be resumed, so a fresh ${toLabel} thread was created with recomposed history.`
      : reason === 'thread-missing'
        ? `[Session Recovery Handoff] The previous native ${toLabel} thread was missing upstream, so a fresh ${toLabel} thread was created with recomposed history.`
        : `[Session Restart Handoff] The native ${toLabel} thread was intentionally restarted with recomposed conversation history.`
    : `[Agent Handoff] This conversation was switched from ${fromLabel} to ${toLabel}.`

  const headerLines = [
    '<dsh-host-handoff>',
    headline,
    'You are continuing an ongoing session in a fresh engine thread within the same workspace.',
    'Rules: Do not repeat already completed edits or commands; verify exact current file contents on disk when needed; use your own native tools; respond directly to the user message following this block.',
  ]
  if (typeof cwd === 'string' && cwd.trim()) {
    const trimmedCwd = cwd.trim()
    headerLines.push(`Workspace: ${trimmedCwd}`)
    if (toAgent === 'claude-code') {
      try {
        if (existsSync(path.join(trimmedCwd, 'AGENTS.md')) && !existsSync(path.join(trimmedCwd, 'CLAUDE.md'))) {
          headerLines.push('Workspace Rules: This workspace defines project rules in AGENTS.md (no CLAUDE.md found); read and follow AGENTS.md before making changes.')
        }
      } catch {}
    }
  }
  if (typeof workspaceStatus === 'string' && workspaceStatus.trim()) {
    const clippedGit = clipTextByTokens(workspaceStatus.trim(), Math.min(600, Math.floor(budget * 0.08)))
    if (clippedGit) {
      headerLines.push('Current Git Workspace Snapshot:')
      headerLines.push(clippedGit)
    }
  }
  const headerBlock = headerLines.join('\n')
  const footerBlock = '</dsh-host-handoff>'
  let usedTokens = estimateHandoffTokens(headerBlock) + estimateHandoffTokens(footerBlock) + 16

  const sections = [headerBlock]
  let usedCompactionSummary = false

  // Reserve and include compaction summary anchor when available.
  if (timeline.latestCompaction?.summary) {
    const cap = Math.max(400, Math.floor(budget * 0.35))
    const summaryText = clipTextByTokens(timeline.latestCompaction.summary, cap)
    if (summaryText) {
      const section = `## Prior Compacted Summary\n${summaryText}`
      usedTokens += estimateHandoffTokens(section) + 8
      sections.push(section)
      usedCompactionSummary = true
    }
  }

  // Reserve an anchor for the original user request when it is not already covered as the sole recent item.
  let anchorItem
  if (timeline.firstUserRequest?.text) {
    const alreadyFirstIncludedCandidate = timeline.items.length > 0 && timeline.items[0].seq === timeline.firstUserRequest.seq
    const anchorBudget = Math.max(200, Math.floor(budget * 0.15))
    const anchorText = clipTextByTokens(timeline.firstUserRequest.text, anchorBudget)
    if (anchorText && (!alreadyFirstIncludedCandidate || timeline.items.length > 4)) {
      anchorItem = { seq: timeline.firstUserRequest.seq, text: anchorText }
    }
  }

  const anchorSection = anchorItem ? `## Original Request\n${anchorItem.text}` : ''
  const anchorTokens = anchorSection ? estimateHandoffTokens(anchorSection) + 8 : 0

  // Select timeline items newest-first within remaining token budget.
  const totalItems = timeline.items.length
  const selected = []
  const maxSingleItemTokens = Math.max(250, Math.floor(budget * 0.28))
  let remaining = Math.max(0, budget - usedTokens - anchorTokens - 48)

  for (let i = timeline.items.length - 1; i >= 0; i--) {
    const item = timeline.items[i]
    const formatted = formatTimelineItem(item, maxSingleItemTokens)
    const cost = estimateHandoffTokens(formatted) + 4
    if (selected.length > 0 && cost > remaining) break
    if (selected.length === 0 && cost > remaining && remaining >= 80) {
      const fitted = formatTimelineItem(item, remaining)
      selected.push({ seq: item.seq, text: fitted })
      remaining = 0
      break
    }
    selected.push({ seq: item.seq, text: formatted })
    remaining = Math.max(0, remaining - cost)
  }
  selected.reverse()

  const omittedItems = Math.max(0, totalItems - selected.length)
  const truncated = omittedItems > 0

  // Avoid duplicating the original request if it is already the first selected timeline entry.
  const includeAnchor = Boolean(anchorItem) && (selected.length === 0 || selected[0].seq !== anchorItem.seq)
  if (includeAnchor) {
    sections.push(anchorSection)
    usedTokens += anchorTokens
  }

  if (selected.length > 0) {
    const transcriptLines = ['## Recent Conversation & Actions']
    if (omittedItems > 0) {
      const recallHint = includeHistoryToolHint && EXTERNAL_ENGINE_IDS.includes(toAgent)
        ? ' To inspect omitted earlier messages or tool outcomes on demand, call dsh_collaboration with name="read_handoff_history" and arguments={"offset":0,"limit":20} (optional "query" keyword filter).'
        : ''
      transcriptLines.push(`[... ${omittedItems} earlier message(s)/action(s) omitted to fit the handoff budget; inspect workspace files directly if older details are needed.${recallHint} ...]`)
    }
    for (const entry of selected) transcriptLines.push(entry.text)
    const transcriptSection = transcriptLines.join('\n')
    sections.push(transcriptSection)
    usedTokens += estimateHandoffTokens(transcriptSection) + 4
  } else if (!usedCompactionSummary && !includeAnchor) {
    sections.push('## Recent Conversation & Actions\n(No prior textual turns were recorded before switching.)')
  }

  sections.push(footerBlock)
  const text = sanitizeForTarget(sections.join('\n\n'), toAgent)
  const estimatedTokens = estimateHandoffTokens(text)

  return {
    text,
    stats: {
      totalItems,
      includedItems: selected.length,
      omittedItems,
      estimatedTokens,
      tokenBudget: budget,
      usedCompactionSummary,
      truncated,
    },
    preview: `${fromLabel} → ${toLabel}`,
  }
}

/**
 * Compose a concise transition note when switching from an external Agent back to
 * native DSH (`deepseek-harness`). DSH already receives the Session's model surface,
 * so this bridges workspace state, native-only synced replies, and tool boundaries.
 */
export function composeNativeDshHandoffNote(session, {
  fromAgent,
  cwd,
  workspaceStatus,
  tokenBudget = 4_000,
  beforeSeq,
} = {}) {
  const fromLabel = handoffAgentLabel(fromAgent)
  const budget = Math.max(1_000, Math.min(12_000, Number.isFinite(tokenBudget) ? Math.floor(tokenBudget) : 4_000))
  const timeline = extractCanonicalTimeline(session, { beforeSeq })
  const lines = [
    '<dsh-host-handoff>',
    `[Agent Handoff] Switched from ${fromLabel} to native DSH.`,
    'Previous turns in this conversation were executed by an external engine whose historical tool activity has been flattened to text.',
    'Use your own native DSH tools to inspect or modify files as needed, and continue seamlessly with the user request below.',
  ]
  if (typeof cwd === 'string' && cwd.trim()) lines.push(`Workspace: ${cwd.trim()}`)
  if (typeof workspaceStatus === 'string' && workspaceStatus.trim()) {
    const clippedGit = clipTextByTokens(workspaceStatus.trim(), 500)
    if (clippedGit) lines.push(`Current Git Workspace Snapshot:\n${clippedGit}`)
  }
  if (timeline.latestCompaction?.summary) {
    const summary = clipTextByTokens(timeline.latestCompaction.summary, Math.floor(budget * 0.5))
    if (summary) lines.push(`Prior External Compaction Summary:\n${summary}`)
  }
  lines.push('</dsh-host-handoff>')
  const text = lines.join('\n\n')
  return {
    text,
    stats: {
      totalItems: timeline.items.length,
      includedItems: timeline.items.length,
      omittedItems: 0,
      estimatedTokens: estimateHandoffTokens(text),
      tokenBudget: budget,
      usedCompactionSummary: Boolean(timeline.latestCompaction?.summary),
      truncated: false,
    },
    preview: `${fromLabel} → DSH`,
  }
}

const FOREIGN_CALL_ID_PREFIXES = ['dsh-host:', 'codexhost:', 'hostcollab:']

function isForeignToolCall(callId, toolName, admittedToolNames) {
  if (typeof callId === 'string' && FOREIGN_CALL_ID_PREFIXES.some(prefix => callId.startsWith(prefix))) return true
  if (admittedToolNames && admittedToolNames.size > 0 && typeof toolName === 'string' && toolName && !admittedToolNames.has(toolName)) {
    return true
  }
  return false
}

/**
 * Non-destructively normalize foreign external-agent tool calls/results inside an
 * outgoing native DSH `llm/stream` message array so target LLM APIs never reject
 * unknown tool schemas or external call IDs after switching back to DSH.
 */
export function sanitizeMessagesForNativeDsh(messages, tools, helpers) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const admitted = Array.isArray(tools)
    ? new Set(tools.map(tool => tool?.name ?? tool?.function?.name).filter(name => typeof name === 'string' && name))
    : undefined

  const foreignIds = new Map()
  let needsTransform = false

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool-call' && isForeignToolCall(block.id, block.name, admitted)) {
          foreignIds.set(block.id, { name: block.name, arguments: block.arguments })
          needsTransform = true
        }
      }
    } else if (msg.role === 'tool') {
      const directId = msg.toolCallId ?? msg.callId ?? msg.source?.callId
      if (typeof directId === 'string' && isForeignToolCall(directId, undefined, undefined)) {
        needsTransform = true
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const cid = block?.callId ?? block?.toolCallId ?? block?.tool_use_id
          if (typeof cid === 'string' && isForeignToolCall(cid, undefined, undefined)) {
            needsTransform = true
          }
        }
      }
    }
  }

  if (!needsTransform) return messages

  const makeUserTextMessage = text => (typeof helpers?.createUserMessage === 'function'
    ? helpers.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    : { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

  const result = []
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') { result.push(msg); continue }

    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      let msgChanged = false
      const nextContent = []
      for (const block of msg.content) {
        if (block?.type === 'tool-call' && foreignIds.has(block.id)) {
          msgChanged = true
          const argText = typeof block.arguments === 'string'
            ? clipText(block.arguments.replace(/\s+/g, ' '), 240)
            : clipText(JSON.stringify(block.arguments ?? {}), 240)
          nextContent.push({ type: 'text', text: `[Previous external agent tool call: ${block.name}(${argText})]` })
        } else if (block?.type === 'reasoning' && block.signature !== undefined) {
          msgChanged = true
          const { signature: _sig, ...rest } = block
          if (typeof rest.text === 'string' && rest.text.trim()) nextContent.push(rest)
        } else {
          nextContent.push(block)
        }
      }
      if (!msgChanged) {
        result.push(msg)
      } else if (nextContent.length > 0) {
        result.push({ ...msg, content: nextContent })
      }
      continue
    }

    if (msg.role === 'tool') {
      const directId = msg.toolCallId ?? msg.callId ?? msg.source?.callId
      if (typeof directId === 'string' && (foreignIds.has(directId) || isForeignToolCall(directId, undefined, undefined))) {
        const call = foreignIds.get(directId)
        const text = cleanPromptText(extractTextBlocks(msg.content))
        const summary = summarizeToolAction(call?.name, call?.arguments, text, msg.isError === true)
        result.push(makeUserTextMessage(`[Previous external agent tool result] ${summary.text}`))
        continue
      }
      if (Array.isArray(msg.content)) {
        const matched = msg.content.some(block => {
          const cid = block?.callId ?? block?.toolCallId ?? block?.tool_use_id
          return typeof cid === 'string' && (foreignIds.has(cid) || isForeignToolCall(cid, undefined, undefined))
        })
        if (matched) {
          const lines = msg.content.map(block => {
            const cid = block?.callId ?? block?.toolCallId ?? block?.tool_use_id
            const call = typeof cid === 'string' ? foreignIds.get(cid) : undefined
            const text = cleanPromptText(extractTextBlocks(block?.content ?? block?.text ?? ''))
            return `[Previous external agent tool result] ${summarizeToolAction(call?.name, call?.arguments, text, block?.isError === true).text}`
          })
          result.push(makeUserTextMessage(lines.join('\n')))
          continue
        }
      }
    }

    result.push(msg)
  }

  return result
}

/** Best-effort, bounded workspace git status + diff stat snapshot. Never throws. */
export async function readWorkspaceGitSnapshot(cwd, { timeoutMs = 1500, maxChars = 1800 } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return ''
  try {
    const opts = { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 }
    const [branchRes, statusRes, diffRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).catch(() => null),
      execFileAsync('git', ['status', '--short', '--untracked-files=normal'], opts).catch(() => null),
      execFileAsync('git', ['diff', '--stat'], opts).catch(() => null),
    ])
    const branch = branchRes?.stdout?.trim()
    const status = statusRes?.stdout?.trim()
    const diffStat = diffRes?.stdout?.trim()
    if (!branch && !status && !diffStat) return ''
    const parts = []
    if (branch) parts.push(`Branch: ${branch}`)
    if (status) {
      const statusLines = status.split(/\r?\n/u)
      const shown = statusLines.slice(0, 25)
      parts.push(`Status:\n${shown.join('\n')}${statusLines.length > shown.length ? `\n... (+${statusLines.length - shown.length} more files)` : ''}`)
    } else {
      parts.push('Status: clean working tree')
    }
    if (diffStat) {
      const diffLines = diffStat.split(/\r?\n/u)
      parts.push(`Diff stat:\n${diffLines.slice(-12).join('\n')}`)
    }
    return clipText(parts.join('\n'), maxChars)
  } catch {
    return ''
  }
}
