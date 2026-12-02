// UI-only projection of durable, ignorable plugin agent-handoff events. No execution or model surface writes.
// Literal copy of host-identity.mjs (build-client.mjs strips imports): write dsh-host, read both.
const NATIVE_HANDOFF_EVENTS = ['plugin:dsh-host/handoff', 'plugin:codexhost/handoff']
const NATIVE_HANDOFF_AGENTS = new Set(['codex', 'claude-code', 'antigravity', 'deepseek-harness'])
const NATIVE_HANDOFF_PHASES = new Set(['pending', 'delivered', 'cancelled'])
const NATIVE_HANDOFF_NODE_KIND = 'dsh-host-handoff'

function nativeHandoffAgentLabel(agentId) {
  if (agentId === 'codex') return 'Codex'
  if (agentId === 'claude-code') return 'Claude Code'
  if (agentId === 'antigravity') return 'Antigravity'
  if (agentId === 'deepseek-harness') return 'DSH'
  return String(agentId ?? '')
}

function nativeHandoffFormatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return ''
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(value))
}

function nativeHandoffRecord(event) {
  if (!NATIVE_HANDOFF_EVENTS.includes(event?.type)) return null
  const data = event?.data
  if (!data || data.version !== 1
    || typeof data.handoffId !== 'string' || !data.handoffId
    || !NATIVE_HANDOFF_PHASES.has(data.phase)
    || !NATIVE_HANDOFF_AGENTS.has(data.fromAgent)
    || !NATIVE_HANDOFF_AGENTS.has(data.toAgent)) return null
  return {
    handoffId: data.handoffId,
    phase: data.phase,
    reason: typeof data.reason === 'string' ? data.reason : undefined,
    fromAgent: data.fromAgent,
    toAgent: data.toAgent,
    fromThreadId: typeof data.fromThreadId === 'string' ? data.fromThreadId : undefined,
    toThreadId: typeof data.toThreadId === 'string' ? data.toThreadId : undefined,
    localTurn: Number.isSafeInteger(data.localTurn) ? data.localTurn : undefined,
    switchedAt: Number.isFinite(data.switchedAt) ? data.switchedAt : undefined,
    deliveredAt: Number.isFinite(data.deliveredAt) ? data.deliveredAt : undefined,
    stats: data.stats && typeof data.stats === 'object' ? data.stats : undefined,
  }
}

function nativeHandoffMatch(event) {
  const parsed = nativeHandoffRecord(event)
  return parsed === null ? null : { id: parsed.handoffId, role: 'update' }
}

export function nativeHandoffFormat(state) {
  const fromLabel = nativeHandoffAgentLabel(state.fromAgent)
  const toLabel = nativeHandoffAgentLabel(state.toAgent)
  const sameEngine = state.fromAgent === state.toAgent
  const reason = state.reason
  const route = sameEngine ? toLabel : `${fromLabel} → ${toLabel}`
  const headline = sameEngine
    ? reason === 'resume-fallback'
      ? `原 ${toLabel} 会话不可恢复，已自动重建`
      : reason === 'thread-missing'
        ? `原 ${toLabel} 会话已失效，已安排重建`
        : `已重建 ${toLabel} 会话`
    : `已切换 Agent：${route}`
  if (state.phase === 'pending') {
    return {
      route,
      headline: sameEngine && reason === 'manual-restart' ? `已安排重建 ${toLabel} 会话` : headline,
      subtitle: '下条消息将自动重组上下文并开启全新引擎会话',
      detailLines: [
        ...(sameEngine ? [`引擎：${toLabel}`] : [`来源 Agent：${fromLabel}`, `目标 Agent：${toLabel}`]),
        ...(reason === 'thread-missing' ? ['触发原因：原引擎会话在上游已丢失或失效'] : reason === 'manual-restart' ? ['触发原因：手动重建引擎会话'] : []),
        '状态：待交接（发送下一条消息时注入重组上下文）',
      ],
    }
  }
  const stats = state.stats ?? {}
  const tokensText = Number.isFinite(stats.estimatedTokens) && stats.estimatedTokens > 0
    ? `约 ${nativeHandoffFormatTokens(stats.estimatedTokens)} tokens`
    : ''
  const itemsText = Number.isSafeInteger(stats.includedItems) && stats.includedItems > 0
    ? `${stats.includedItems} 条上下文`
    : ''
  const compactTag = stats.usedCompactionSummary ? '含压缩摘要' : ''
  const parts = [itemsText, tokensText, compactTag].filter(Boolean)
  const subtitle = parts.length > 0 ? `已重组上下文（${parts.join(' · ')}）` : '已重组上下文并开启全新引擎会话'
  const detailLines = sameEngine
    ? [
      `引擎：${toLabel}`,
      reason === 'resume-fallback'
        ? '触发原因：原原生会话无法恢复（自动回退重建）'
        : reason === 'thread-missing'
          ? '触发原因：核查确认原原生会话已失效并重建'
          : '触发原因：手动重建引擎会话',
    ]
    : [
      `来源 Agent：${fromLabel}`,
      `目标 Agent：${toLabel}`,
    ]
  if (Number.isSafeInteger(stats.includedItems)) {
    const omitted = Number.isSafeInteger(stats.omittedItems) && stats.omittedItems > 0 ? `（省略更早 ${stats.omittedItems} 条，Agent 可按需回查）` : ''
    detailLines.push(`重组条目：${stats.includedItems} 条${omitted}`)
  }
  if (Number.isFinite(stats.estimatedTokens) && stats.estimatedTokens > 0) {
    const cap = Number.isFinite(stats.tokenBudget) && stats.tokenBudget > 0 ? ` / 预算 ${nativeHandoffFormatTokens(stats.tokenBudget)}` : ''
    detailLines.push(`估算上下文：约 ${nativeHandoffFormatTokens(stats.estimatedTokens)}${cap} tokens`)
  }
  if (stats.usedCompactionSummary) detailLines.push('上下文锚点：已继承最近一次原生压缩摘要')
  return {
    route,
    headline: sameEngine && reason === 'thread-missing' ? `原 ${toLabel} 会话已失效，已重建` : headline,
    subtitle,
    detailLines,
  }
}

function nativeHandoffProjection(context) {
  const ordered = [...context.matches].sort((left, right) => left.event.seq - right.event.seq)
  let first
  let latest
  let state = null
  for (const match of ordered) {
    const parsed = nativeHandoffRecord(match.event)
    if (parsed === null || parsed.handoffId !== context.id) continue
    if (first === undefined) first = match.event
    latest = match.event
    state = state === null ? { ...parsed } : { ...state, ...parsed, stats: parsed.stats ?? state.stats }
  }
  if (state === null || first === undefined || latest === undefined) return null
  return { first, latest, state }
}

function nativeHandoffDefinition() {
  return {
    kind: 'dsh-host-native-handoff-chat',
    target: 'chat',
    match: Object.fromEntries(NATIVE_HANDOFF_EVENTS.map(type => [type, nativeHandoffMatch])),
    start: (_context, match) => match.event,
    update: (_context, match) => match.event,
    publication: () => 'immediate',
    buildViewNode(context) {
      const projected = nativeHandoffProjection(context)
      if (projected === null) return null
      const { first, latest, state } = projected
      const visible = state.phase !== 'cancelled'
      const formatted = nativeHandoffFormat(state)
      return {
        key: context.key,
        id: context.id,
        target: 'chat',
        anchorSeq: first.seq,
        location: { kind: 'session' },
        visibility: visible ? 'visible' : 'hidden',
        kind: NATIVE_HANDOFF_NODE_KIND,
        data: {
          kind: NATIVE_HANDOFF_NODE_KIND,
          seq: latest.seq,
          time: latest.time ?? first.time,
          phase: state.phase,
          fromAgent: state.fromAgent,
          toAgent: state.toAgent,
          headline: formatted.headline,
          subtitle: formatted.subtitle,
          detailLines: formatted.detailLines,
        },
      }
    },
  }
}

function nativeHandoffSvg(pathD, size = 14) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  }, h('path', { d: pathD }))
}

function NativeHandoffNodeView({ node }) {
  const data = node?.data ?? {}
  const [open, setOpen] = useState(false)
  const detailLines = Array.isArray(data.detailLines) ? data.detailLines : []
  const fromIcon = typeof AGENT_ICONS !== 'undefined' && AGENT_ICONS[data.fromAgent]
    ? h('img', { src: AGENT_ICONS[data.fromAgent], width: 14, height: 14, alt: '', draggable: false, className: 'ch-handoff-agent-icon' })
    : null
  const toIcon = typeof AGENT_ICONS !== 'undefined' && AGENT_ICONS[data.toAgent]
    ? h('img', { src: AGENT_ICONS[data.toAgent], width: 14, height: 14, alt: '', draggable: false, className: 'ch-handoff-agent-icon' })
    : null
  return h('div', { className: 'ch-handoff', 'data-dsh-host-handoff': data.phase ?? 'delivered' },
    h('button', {
      type: 'button',
      className: 'ch-handoff-bar',
      'aria-expanded': open,
      onClick: () => setOpen(value => !value),
    },
      h('span', { className: 'ch-handoff-icons', 'aria-hidden': true },
        fromIcon,
        nativeHandoffSvg('M4 8h8M9.5 5.5 12 8l-2.5 2.5', 12),
        toIcon,
      ),
      h('span', { className: 'ch-handoff-headline' }, data.headline || '已切换 Agent'),
      data.subtitle ? h('span', { className: 'ch-handoff-subtitle' }, data.subtitle) : null,
      detailLines.length > 0 ? h('span', { className: 'ch-handoff-chevron', 'aria-hidden': true },
        nativeHandoffSvg(open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4', 12),
      ) : null,
    ),
    open && detailLines.length > 0 ? h('div', { className: 'ch-handoff-details' },
      ...detailLines.map((line, index) => h('div', { key: index, className: 'ch-handoff-detail-row' }, line)),
    ) : null,
  )
}

export const nativeHandoffCss = `
.ch-handoff {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  margin: 6px 0;
}
.ch-handoff-bar {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  align-self: flex-start;
  max-width: 100%;
  padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l2, #8883);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-fill-l1, transparent);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.ch-handoff[data-dsh-host-handoff='pending'] .ch-handoff-bar {
  border-style: dashed;
}
@media (hover: hover) {
  .ch-handoff-bar:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.ch-handoff-icons {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}
.ch-handoff-agent-icon {
  object-fit: contain;
  flex: none;
}
.ch-handoff-headline {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.ch-handoff-subtitle {
  color: var(--dsw-alias-label-tertiary);
}
.ch-handoff-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
}
.ch-handoff-details {
  margin-left: 10px;
  padding: 6px 10px;
  border-left: 2px solid var(--dsw-alias-border-l2, #8883);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
.ch-handoff-detail-row + .ch-handoff-detail-row {
  margin-top: 2px;
}
`

/** Register native agent-handoff projection and collapsible divider node into DSH Chat UI. */
export function installNativeHandoffClient(ctx) {
  let disposed = false
  const disposeEvents = ctx.uiConversation.events.register(nativeHandoffDefinition())
  const disposeSlot = typeof ctx.slots?.inject === 'function' && typeof ctx.slots?.register === 'function'
    ? ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
      name: 'conversation.chat.node',
      key: NATIVE_HANDOFF_NODE_KIND,
      locale: 'chat',
      inject: () => ({}),
    }, NativeHandoffNodeView))
    : null
  return () => {
    if (disposed) return
    disposed = true
    disposeSlot?.()
    disposeEvents()
  }
}
