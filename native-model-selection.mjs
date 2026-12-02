import { EXTERNAL_PRESETS, EXTERNAL_ENGINE_IDS, hostProvider, isHostProvider } from './external-engines.mjs'
import { isHostRecord } from './host-identity.mjs'

const MISSING_MODEL_PATTERN = /has no provider\/model/i
const activeFallbacks = new WeakSet()

export function isMissingModelSelectionError(error) {
  return MISSING_MODEL_PATTERN.test(String(error?.message ?? error ?? ''))
}

function isValidSelection(value) {
  return Boolean(
    value
    && typeof value.provider === 'string'
    && value.provider.trim()
    && typeof value.model === 'string'
    && value.model.trim()
  )
}

function isSyntheticHostSelection(value) {
  return Boolean(value && (value.provider === 'dsh-host' || isHostProvider(value.provider)))
}

function tryReadCurrent(agent) {
  if (!agent?.model || typeof agent.model.current !== 'function' || activeFallbacks.has(agent)) return undefined
  try {
    const current = agent.model.current()
    return isValidSelection(current) ? current : undefined
  } catch {
    return undefined
  }
}

function externalSessionRoute(session, harnessId) {
  const events = session?.snapshotEvents?.() ?? []
  let resolvedHarness = EXTERNAL_ENGINE_IDS.includes(harnessId) ? harnessId : undefined
  let configModel
  let threadModel
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.ignorable !== true || !event.data) continue
    if (isHostRecord(event.type, 'configuration')) {
      const candidateHarness = EXTERNAL_ENGINE_IDS.includes(event.data.harnessId) ? event.data.harnessId : undefined
      if (resolvedHarness && candidateHarness && candidateHarness !== resolvedHarness) continue
      resolvedHarness ??= candidateHarness
      if (configModel === undefined && typeof event.data.modelId === 'string' && event.data.modelId.trim()) {
        configModel = event.data.modelId.trim()
      }
    } else if (isHostRecord(event.type, 'thread')) {
      const candidateHarness = EXTERNAL_ENGINE_IDS.includes(event.data.harnessId) ? event.data.harnessId : undefined
      if (resolvedHarness && candidateHarness && candidateHarness !== resolvedHarness) continue
      resolvedHarness ??= candidateHarness
      const applied = event.data.appliedConfiguration?.modelId
      if (threadModel === undefined && typeof applied === 'string' && applied.trim()) {
        threadModel = applied.trim()
      }
    }
    if (resolvedHarness && configModel !== undefined) break
  }
  const provider = resolvedHarness ? hostProvider(resolvedHarness) : 'dsh-host'
  const model = configModel ?? threadModel ?? resolvedHarness ?? 'external'
  return { provider, model }
}

/**
 * Resolve a fallback DSH ModelSelection for an external-engine Agent (such as a
 * seeded sidechat or reloaded subagent) whose session has no persisted DSH
 * `model/selected` event and no in-memory AgentOptions.provider/model.
 *
 * Prefers a real DSH selection from the parent/root Agent in the same tree when
 * available, and otherwise synthesizes the external engine's own route.
 */
export function resolveFallbackModelSelection(ctx, agent, harnessId) {
  if (agent) activeFallbacks.add(agent)
  try {
    const ancestors = []
    const parentId = agent?.session?.header?.parentSession
    if (typeof parentId === 'string' && parentId) {
      const parent = ctx?.agents?.get?.(parentId)
      if (parent && parent !== agent) ancestors.push(parent)
    }
    try {
      const root = ctx?.subagents?.rootOf?.(agent)
      if (root && root !== agent && !ancestors.includes(root)) ancestors.push(root)
    } catch {}
    let ancestorFallback
    for (const ancestor of ancestors) {
      const selection = tryReadCurrent(ancestor)
      if (!selection) continue
      if (!isSyntheticHostSelection(selection)) return selection
      ancestorFallback ??= selection
    }
    const preset = agent?.session ? ctx?.agentPresets?.presetForSession?.(agent.session) : undefined
    const resolvedHarness = EXTERNAL_ENGINE_IDS.includes(harnessId) ? harnessId : EXTERNAL_PRESETS[preset]
    return externalSessionRoute(agent?.session, resolvedHarness) ?? ancestorFallback
  } finally {
    if (agent) activeFallbacks.delete(agent)
  }
}

/**
 * Read `agent.model.current()` when present, falling back only when the Agent
 * has no DSH provider/model configured. Preserves the exact object returned by
 * `agent.model.current()` whenever it succeeds.
 */
export function resolveAgentModelSelection(ctx, agent, harnessId) {
  if (agent?.model && typeof agent.model.current === 'function') {
    try {
      const current = agent.model.current()
      if (isValidSelection(current)) return current
    } catch (error) {
      if (!isMissingModelSelectionError(error)) throw error
    }
  }
  return resolveFallbackModelSelection(ctx, agent, harnessId)
}
