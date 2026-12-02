import test from 'node:test'
import assert from 'node:assert/strict'
import { HostCollaboration } from '../host-collaboration.mjs'
import { AutonomousTeamCollaboration } from '../autonomous-team-collaboration.mjs'
import { NativeSessionDriver, prepareExternalReferences } from '../native-session-driver.mjs'
import { completeExternalTitle } from '../native-title.mjs'
import { resolveAgentModelSelection } from '../native-model-selection.mjs'

const missingModelError = id => new Error(
  `agent "${id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`,
)

function makeSession(id, { parentSession, isSeeded = false, origin = 'subagent', events = [] } = {}) {
  const list = [...events]
  return {
    id,
    header: {
      cwd: 'D:/Desktop',
      origin,
      ...(parentSession ? { parentSession } : {}),
      ...(isSeeded ? { isSeeded: true } : {}),
    },
    snapshotEvents: () => list,
    append(type, data, extra = {}) {
      const event = {
        type,
        data,
        seq: list.length,
        ...(type.startsWith('plugin:') ? { ignorable: true } : {}),
        ...extra,
      }
      list.push(event)
      return event
    },
  }
}

test('HostCollaboration.open falls back to parent DSH model selection or external route for sidechat without provider/model', async () => {
  const parentSelection = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const parentSession = makeSession('session-parent', { origin: 'user' })
  const parentAgent = { id: 'session-parent', session: parentSession, model: { current: () => parentSelection } }
  const sideSession = makeSession('session-3c149e30-6ccb-4def-8c7a-e59002f64fcc', {
    parentSession: 'session-parent',
    isSeeded: true,
    events: [
      { type: 'plugin:dsh-host/thread', ignorable: true, data: { version: 1, sessionId: 'session-parent', phase: 'ready', harnessId: 'antigravity', threadId: 't-parent', appliedConfiguration: { modelId: 'gemini-4-neon' } } },
    ],
  })
  const sideAgent = {
    id: sideSession.id,
    session: sideSession,
    model: { current() { throw missingModelError(sideSession.id) } },
  }
  const resolves = []
  const toolSet = { view: () => new Map(), dispose() {} }
  const agentsMap = new Map([[parentAgent.id, parentAgent], [sideAgent.id, sideAgent]])
  const ctx = {
    agents: { get: id => agentsMap.get(id) },
    agentPresets: { presetForSession: () => 'dsh-host-antigravity' },
    subagents: { rootOf: () => parentAgent, namesOf: () => ({ self: 'side' }) },
    sessionPersistence: { async flush() {} },
    tools: {
      resolve: async input => { resolves.push(input); return toolSet },
      schemas: () => [],
      get: () => undefined,
    },
  }
  const helpers = { ToolCallId: v => v, createAssistantMessage: v => v, createToolResultMessage: v => v, appendPluginRecord: (s, t, d) => s.append(t, d) }
  const collab = new HostCollaboration(ctx, helpers)

  // Case 1: parent has a real DSH selection -> inherit it for ctx.tools.resolve
  const lease1 = await collab.open({ agent: sideAgent, turn: 2, step: 1, signal: new AbortController().signal })
  await lease1.close()
  assert.equal(resolves[0].modelSelection, parentSelection)

  // Case 2: parent also has no DSH provider/model -> synthesize external engine route from session records
  parentAgent.model.current = () => { throw missingModelError(parentAgent.id) }
  const lease2 = await collab.open({ agent: sideAgent, turn: 3, step: 1, signal: new AbortController().signal })
  await lease2.close()
  assert.deepEqual(resolves[1].modelSelection, { provider: 'dsh-host/antigravity', model: 'gemini-4-neon' })
})

test('NativeSessionDriver guards agent.model.current for external sidechat turns, preserves native errors, and restores on dispose', async () => {
  class AgentModelProto {
    constructor(id) { this.id = id }
    current() { throw missingModelError(this.id) }
  }
  const sideSession = makeSession('session-3c149e30-6ccb-4def-8c7a-e59002f64fcc', {
    parentSession: 'session-parent',
    isSeeded: true,
    events: [
      { type: 'plugin:dsh-host/configuration', ignorable: true, data: { harnessId: 'antigravity', modelId: 'gemini-4-neon', permissionModeId: 'dangerously-skip-permissions' } },
      { type: 'subagent/descriptor', data: { mode: 'continuable', provider: 'sidechat', label: 'Side: test' } },
    ],
  })
  const sideAgent = { id: sideSession.id, session: sideSession, model: new AgentModelProto(sideSession.id) }
  const nativeSession = makeSession('session-native', { origin: 'user' })
  const nativeAgent = { id: nativeSession.id, session: nativeSession, model: new AgentModelProto(nativeSession.id) }

  let sidePreset = 'dsh-host-antigravity'
  const hooks = new Map()
  const preStepHooks = []
  const resolves = []
  const listeners = new Set()
  const toolSet = { view: () => new Map(), dispose() {} }
  const ctx = {
    on(name, fn, opts) {
      if (name === 'agent/pre-step') opts?.prepend ? preStepHooks.unshift(fn) : preStepHooks.push(fn)
      else hooks.set(name, fn)
    },
    effect() {},
    get() { return undefined },
    agents: { list: () => [sideAgent, nativeAgent], get: () => undefined },
    agentPresets: { presetForSession: s => (s === sideSession ? sidePreset : 'standard') },
    subagents: { rootOf: a => a, namesOf: () => ({ self: 'side' }) },
    sessionPersistence: { async flush() {} },
    tools: {
      resolve: async input => { resolves.push(input); return toolSet },
      schemas: () => [],
      get: () => undefined,
    },
  }
  const peer = {
    closed: new Promise(() => {}),
    close() {},
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async request(method, params) {
      if (method === 'codexhost/harness/inspect') {
        return {
          status: 'ready',
          catalog: { models: [{ ref: { id: 'gemini-4-neon' }, label: 'Gemini 4 Neon' }] },
          permissionModes: { modes: [{ id: 'dangerously-skip-permissions', label: 'Skip' }], defaultModeId: 'dangerously-skip-permissions' },
        }
      }
      if (method === 'thread/start') return { thread: { id: 'thread-side-1' } }
      if (method === 'codexhost/thread/usage/inspect') return { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' } } }
      if (method === 'turn/start') {
        setImmediate(() => {
          for (const fn of listeners) {
            fn({ method: 'item/completed', params: { threadId: params.threadId, turnId: 'turn-1', item: { id: 'm1', type: 'agentMessage', text: 'reply' } } })
            fn({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } } })
          }
        })
        return { turn: { id: 'turn-1' } }
      }
      throw new Error(`unexpected method: ${method}`)
    },
  }
  const helpers = {
    ToolCallId: v => v,
    appendPluginRecord: (s, t, d) => s.append(t, d),
    agentEvents: () => ({ emit() {} }),
    AssistantStreamAccumulator: class { push(v) { return v } snapshot() { return [] } },
    BlockAssembler: class { push() {} blocks() { return [{ type: 'text', text: 'reply' }] } },
    createUserMessage: v => v,
    createAssistantMessage: v => v,
    createToolResultMessage: v => v,
  }
  const driver = new NativeSessionDriver(ctx, helpers, { connect: async () => peer, turnTimeoutMs: 5000, cancelTimeoutMs: 50 })
  const collab = new HostCollaboration(ctx, helpers)
  driver.setCollaboration(collab)
  driver.install()

  // Native DSH agent must still throw its real missing provider/model error
  assert.throws(() => nativeAgent.model.current(), /has no provider\/model/)

  // External sidechat agent resolves cleanly even if a downstream pre-step middleware calls agent.model.current()
  let observedByDownstream
  const payload = {
    agent: sideAgent,
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '前端任选：Fuse_H 或 Comp-L (1.8ms)是什么' }] }],
  }
  const decision = await preStepHooks[0](payload, async () => {
    observedByDownstream = sideAgent.model.current()
    return { kind: 'enter', messages: payload.messages }
  })
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.deepEqual(observedByDownstream, { provider: 'dsh-host/antigravity', model: 'gemini-4-neon' })
  assert.deepEqual(resolves[0].modelSelection, { provider: 'dsh-host/antigravity', model: 'gemini-4-neon' })

  // Switching the session back to native DSH restores the original error behavior immediately
  sidePreset = 'standard'
  assert.throws(() => sideAgent.model.current(), /has no provider\/model/)

  // Unloading the driver restores the prototype property cleanly (no own-property residue)
  sidePreset = 'dsh-host-antigravity'
  await driver.dispose()
  assert.equal(Object.prototype.hasOwnProperty.call(sideAgent.model, 'current'), false)
  assert.throws(() => sideAgent.model.current(), /has no provider\/model/)
})

test('AutonomousTeamCollaboration, prepareExternalReferences, and completeExternalTitle handle missing provider/model cleanly', async () => {
  const session = makeSession('session-auto-side', {
    events: [
      { type: 'plugin:dsh-host/thread', ignorable: true, data: { version: 1, harnessId: 'antigravity', phase: 'ready', threadId: 't-auto', sessionId: 'session-auto-side', appliedConfiguration: { modelId: 'gemini-4-neon' } } },
    ],
  })
  const agent = {
    id: session.id,
    status: 'idle',
    session,
    model: { current() { throw missingModelError(session.id) } },
    async runMaintenance(fn) { return fn(new AbortController().signal) },
  }
  const autoResolves = []
  const ctx = {
    agents: { list: () => [agent], get: () => undefined },
    agentPresets: { presetForSession: () => 'dsh-host-antigravity' },
    subagents: { rootOf: () => agent, namesOf: () => ({ self: 'lead' }) },
    sessionPersistence: { async flush() {} },
    tools: {
      async resolve(input) { autoResolves.push(input); return { dispose() {} } },
      schemas: () => [{ name: 'team_task_list', parameters: { type: 'object', properties: {} } }],
      get: () => undefined,
    },
    get(key) {
      if (key === 'sessionReferenceResolver') {
        return {
          async prepare(_a, content, _refs, route) {
            return { content, additionalContext: { source: { kind: 'session-reference' }, content: [{ type: 'text', text: `${route.provider}:${route.model}` }] } }
          },
        }
      }
      if (key === 'sessionTitle') return { get: () => ({ title: 'raw', eventSeq: 1, source: { kind: 'fallback' } }) }
      if (key === 'llm') throw new Error('completeExternalTitle must not call DSH llm with a synthetic host provider')
      return undefined
    },
  }
  const helpers = {
    ToolCallId: v => v,
    appendPluginRecord: (s, t, d) => s.append(t, d),
    parseSessionReferenceText: text => ({ text: '@ref', references: [{ sessionId: 'src', label: 'ref' }] }),
  }
  const peer = {
    async request(method, params) {
      if (method === 'thread/turns/list') return { data: [{ id: 'turn-1', status: 'inProgress', items: [] }], nextCursor: null }
      return { thread: { id: params.threadId, status: { type: 'active' }, turns: [] } }
    },
  }

  // AutonomousTeamCollaboration resolves tools without crashing
  const autoBridge = new AutonomousTeamCollaboration(ctx, helpers, {
    connect: async () => peer,
    owner: () => 'antigravity',
    isRequested: () => false,
    isStopped: () => false,
    lifecycleSignal: new AbortController().signal,
    bound: r => r,
  })
  const autoResult = await autoBridge.call({ threadId: 't-auto', id: 'mcp:1', name: '__list__', arguments: {} })
  assert.notEqual(autoResult.isError, true)
  assert.deepEqual(autoResolves[0].modelSelection, { provider: 'dsh-host/antigravity', model: 'gemini-4-neon' })

  // prepareExternalReferences falls back cleanly
  const refMsg = { source: { kind: 'user' }, content: [{ type: 'text', text: '@[ref](dsh-session:InNyYyI)' }] }
  const prepared = await prepareExternalReferences(ctx, helpers, agent, [refMsg], new AbortController().signal)
  assert.equal(prepared[1].content[0].text, 'dsh-host/antigravity:gemini-4-neon')

  // completeExternalTitle returns false cleanly when no real DSH route exists
  const titleOk = await completeExternalTitle(ctx, agent, [{ seq: 1, text: 'hello' }], new AbortController().signal, { enabled: true })
  assert.equal(titleOk, false)

  // Non-missing errors from agent.model.current() are never swallowed
  const brokenAgent = { id: 'broken', session, model: { current() { throw new TypeError('unexpected failure') } } }
  assert.throws(() => resolveAgentModelSelection(ctx, brokenAgent), /unexpected failure/)
})
