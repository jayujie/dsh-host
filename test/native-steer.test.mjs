import test from 'node:test'
import assert from 'node:assert/strict'
import { NativeSessionDriver } from '../native-session-driver.mjs'

function createSteerFixture({ harness = 'codex', onInspect, onSteer } = {}) {
  const presetMap = {
    codex: 'dsh-host-codex',
    'claude-code': 'dsh-host-claude-code',
    antigravity: 'dsh-host-antigravity',
  }
  const events = []
  const calls = []
  const streamFrames = []
  const sessionEventHandlers = []
  const peerListeners = new Set()
  const inboxState = { 'next-turn': [], 'next-step': [] }

  const session = {
    id: `steer-${harness}`,
    header: { cwd: 'D:/fixture' },
    snapshotEvents: () => [...events],
    append(type, data, meta) {
      const event = { type, data, ...(meta ?? {}), seq: events.length }
      events.push(event)
      for (const fn of sessionEventHandlers) fn(session, event)
      return event
    },
  }

  const inbox = {
    get nextTurn() { return inboxState['next-turn'] },
    get nextStep() { return inboxState['next-step'] },
    splice(target, start, deleteCount, inserted = []) {
      const list = inboxState[target]
      const removed = list.splice(start, deleteCount, ...inserted)
      session.append('agent/inbox/spliced', { target, start, removedCount: removed.length, inserted })
      return removed
    },
  }

  const agent = {
    id: session.id,
    session,
    inbox,
    cancel() {},
    followup(msg) { inbox.splice('next-turn', inboxState['next-turn'].length, 0, [msg]) },
  }

  const helpers = {
    appendPluginRecord: (s, type, data) => s.append(type, data, { ignorable: true }),
    createAssistantMessage: value => value,
    createUserMessage: value => value,
    createToolResultMessage: value => value,
    agentEvents: () => ({
      emit(name, payload) {
        if (name === 'agent/assistant-stream') streamFrames.push(payload.frame)
      },
    }),
    AssistantStreamAccumulator: class {
      rows = []
      push(value) { this.rows.push(value); return value }
      snapshot() { return [...this.rows] }
    },
    BlockAssembler: class {
      #blocks = new Map()
      push(chunk) {
        if (chunk.type === 'block-start') this.#blocks.set(chunk.index, { type: chunk.blockType, text: '' })
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
          const b = this.#blocks.get(chunk.index)
          if (b) b.text += chunk.text
        }
        if (chunk.type === 'block-end' && chunk.block) this.#blocks.set(chunk.index, chunk.block)
      }
      blocks() { return [...this.#blocks.values()] }
    },
  }

  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    on(name, fn) {
      if (name === 'session/event') sessionEventHandlers.push(fn)
    },
    effect() {},
    get() { return undefined },
    agentPresets: { presetForSession: () => presetMap[harness] },
    subagents: { namesOf: () => ({ self: 'lead' }) },
    sessionPersistence: { async flush() {} },
  }

  let turnCount = 0
  let startedResolve
  const turnStarted = new Promise(resolve => { startedResolve = resolve })
  const peer = {
    closed: new Promise(() => {}),
    close() {},
    subscribe(fn) { peerListeners.add(fn); return () => peerListeners.delete(fn) },
    emit(message) { for (const fn of peerListeners) fn(message) },
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'model/list') return { data: [{ model: 'gpt-5', isDefault: true }] }
      if (method === 'codexhost/harness/inspect') {
        const modelId = harness === 'claude-code'
          ? 'claude-model-v1.' + Buffer.from('opus').toString('base64url')
          : 'gemini-4-neon'
        return {
          status: 'ready',
          catalog: { models: [{ ref: { id: modelId }, label: modelId }], defaultModel: { id: modelId } },
          permissionModes: { modes: [{ id: 'bypassPermissions', label: 'Bypass' }], defaultModeId: 'bypassPermissions' },
        }
      }
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: `thread-${harness}` } }
      if (method === 'thread/read') return { thread: { id: `thread-${harness}`, status: { type: 'idle' } } }
      if (method === 'codexhost/thread/usage/inspect') return {}
      if (method === 'turn/start') {
        const id = `host-turn-${++turnCount}`
        setImmediate(() => startedResolve({ threadId: `thread-${harness}`, turnId: id }))
        return { turn: { id } }
      }
      if (method === 'codexhost/thread/steering/inspect') {
        return onInspect ? onInspect(params) : { delivery: 'activeTurn' }
      }
      if (method === 'turn/steer') {
        if (onSteer) return onSteer(params)
        return { turnId: params.expectedTurnId, delivery: 'activeTurn' }
      }
      if (method === 'turn/interrupt') return {}
      throw new Error(`Unexpected Host RPC: ${method}`)
    },
  }

  const driver = new NativeSessionDriver(ctx, helpers, { connect: async () => peer, turnTimeoutMs: 5000 })
  driver.install()

  const startTurn = (text = 'initial prompt') => {
    const controller = new AbortController()
    const runPromise = driver.run({
      agent,
      turn: 1,
      step: 1,
      signal: controller.signal,
      messages: [{ id: 'msg-0', content: [{ type: 'text', text }], source: { kind: 'user' } }],
    })
    return { runPromise, controller }
  }

  const completeTurn = ({ threadId, turnId }) => {
    peer.emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  }

  const pushNextStep = (id, text, source = { kind: 'user' }) => {
    inbox.splice('next-step', inboxState['next-step'].length, 0, [{ id, content: [{ type: 'text', text }], source }])
  }

  const pushNextTurn = (id, text) => {
    inbox.splice('next-turn', inboxState['next-turn'].length, 0, [{ id, content: [{ type: 'text', text }], source: { kind: 'user' } }])
  }

  const waitUntil = async (predicate, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('Timed out waiting for condition')
  }

  return { driver, session, events, calls, streamFrames, inbox, agent, peer, turnStarted, startTurn, completeTurn, pushNextStep, pushNextTurn, waitUntil }
}

test('Codex steers active turn via official turn/steer, checkpoints pre-steer text, and orders transcript chronologically', async () => {
  const f = createSteerFixture({ harness: 'codex' })
  try {
    const { runPromise } = f.startTurn('build project')
    const started = await f.turnStarted

    f.peer.emit({ method: 'item/agentMessage/delta', params: { threadId: started.threadId, turnId: started.turnId, itemId: 'am-1', delta: 'Before steer...' } })
    f.pushNextStep('steer-1', 'also check lint')

    await f.waitUntil(() => f.calls.some(c => c.method === 'turn/steer'))
    await f.waitUntil(() => f.inbox.nextStep.length === 0)

    const steerCall = f.calls.find(c => c.method === 'turn/steer')
    assert.deepEqual(steerCall.params, {
      threadId: started.threadId,
      expectedTurnId: started.turnId,
      input: [{ type: 'text', text: 'also check lint' }],
    })
    assert.equal('codexhostSteerDelivery' in steerCall.params, false, 'official Codex turn/steer must not send extra external fields')

    f.peer.emit({ method: 'item/agentMessage/delta', params: { threadId: started.threadId, turnId: started.turnId, itemId: 'am-2', delta: 'After steer!' } })
    f.completeTurn(started)
    await runPromise

    const surface = f.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message')
    assert.deepEqual(
      surface.map(e => [e.type, e.type === 'user/message' ? e.data.content[0].text : e.data.message.content[0].text]),
      [
        ['user/message', 'build project'],
        ['assistant/message', 'Before steer...'],
        ['user/message', 'also check lint'],
        ['assistant/message', 'After steer!'],
      ],
    )
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 0)
  } finally {
    await f.driver.dispose()
  }
})

test('Codex leaves next-turn queued followup untouched during active turn', async () => {
  const f = createSteerFixture({ harness: 'codex' })
  try {
    const { runPromise } = f.startTurn('first task')
    const started = await f.turnStarted

    f.pushNextTurn('queue-1', 'run after completion')
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(f.calls.filter(c => c.method === 'turn/steer').length, 0)
    assert.equal(f.inbox.nextTurn.length, 1)
    assert.equal(f.inbox.nextTurn[0].id, 'queue-1')

    f.completeTurn(started)
    await runPromise
  } finally {
    await f.driver.dispose()
  }
})

test('Claude Code inspects steering delivery, waits for activeTurn tool window, and steers natively without interrupting', async () => {
  let delivery = 'newTurn'
  const f = createSteerFixture({
    harness: 'claude-code',
    onInspect: () => ({ delivery }),
  })
  try {
    const { runPromise } = f.startTurn('refactor module')
    const started = await f.turnStarted

    // Submitted while Claude is thinking (outside tool window): must stay queued and NOT interrupt.
    f.pushNextStep('steer-claude-1', 'keep backwards compatibility')
    await f.waitUntil(() => f.calls.some(c => c.method === 'codexhost/thread/steering/inspect'))
    await new Promise(resolve => setTimeout(resolve, 30))

    assert.equal(f.calls.filter(c => c.method === 'turn/steer').length, 0)
    assert.equal(f.inbox.nextStep.length, 1, 'message stays in nextStep while delivery is newTurn')

    // Tool starts -> native steer window opens -> driver retries and steers in-place.
    delivery = 'activeTurn'
    f.peer.emit({
      method: 'codexhost/item/started',
      params: { threadId: started.threadId, turnId: started.turnId, item: { itemId: 'tool-1', type: 'commandExecution', command: 'npm test' } },
    })

    await f.waitUntil(() => f.calls.some(c => c.method === 'turn/steer'))
    await f.waitUntil(() => f.inbox.nextStep.length === 0)

    const steerCall = f.calls.find(c => c.method === 'turn/steer')
    assert.equal(steerCall.params.threadId, started.threadId)
    assert.equal(steerCall.params.expectedTurnId, started.turnId)
    assert.equal(steerCall.params.codexhostSteerDelivery, 'activeTurn')
    assert.equal(steerCall.params.clientUserMessageId, 'steer-claude-1')
    assert.deepEqual(steerCall.params.input, [{ type: 'text', text: 'keep backwards compatibility' }])
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 0)

    f.completeTurn(started)
    await runPromise
  } finally {
    await f.driver.dispose()
  }
})

test('Claude Code preserves nextStep message without loss when turn/steer rejects with -32074', async () => {
  const f = createSteerFixture({
    harness: 'claude-code',
    onInspect: () => ({ delivery: 'activeTurn' }),
    onSteer: async () => { throw Object.assign(new Error('Claude Code steer missed the active Turn'), { code: -32074 }) },
  })
  try {
    const { runPromise } = f.startTurn('inspect files')
    const started = await f.turnStarted

    f.pushNextStep('steer-missed', 'skip vendor dir')
    await f.waitUntil(() => f.calls.some(c => c.method === 'turn/steer'))
    await new Promise(resolve => setTimeout(resolve, 30))

    assert.equal(f.inbox.nextStep.length, 1, 'rejected steer must remain in nextStep for next turn')
    assert.equal(f.inbox.nextStep[0].id, 'steer-missed')
    assert.equal(f.events.filter(e => e.type === 'user/message').length, 1, 'rejected steer must not be recorded as sent')
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 0)

    f.completeTurn(started)
    await runPromise
  } finally {
    await f.driver.dispose()
  }
})

test('Antigravity steers active turn natively via inspect + activeTurn delivery without interrupting', async () => {
  const f = createSteerFixture({
    harness: 'antigravity',
    onInspect: () => ({ delivery: 'activeTurn' }),
  })
  try {
    const { runPromise } = f.startTurn('analyze repo')
    const started = await f.turnStarted

    f.peer.emit({ method: 'item/agentMessage/delta', params: { threadId: started.threadId, turnId: started.turnId, itemId: 'ag-1', delta: 'Checking files...' } })
    f.pushNextStep('steer-agy', 'also check tests')

    await f.waitUntil(() => f.calls.some(c => c.method === 'turn/steer'))
    await f.waitUntil(() => f.inbox.nextStep.length === 0)

    const steerCall = f.calls.find(c => c.method === 'turn/steer')
    assert.equal(steerCall.params.threadId, started.threadId)
    assert.equal(steerCall.params.expectedTurnId, started.turnId)
    assert.equal(steerCall.params.codexhostSteerDelivery, 'activeTurn')
    assert.equal(steerCall.params.clientUserMessageId, 'steer-agy')
    assert.deepEqual(steerCall.params.input, [{ type: 'text', text: 'also check tests' }])
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 0)

    f.peer.emit({ method: 'item/agentMessage/delta', params: { threadId: started.threadId, turnId: started.turnId, itemId: 'ag-2', delta: 'Checked tests too!' } })
    f.completeTurn(started)
    await runPromise

    const surface = f.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message')
    assert.deepEqual(
      surface.map(e => [e.type, e.type === 'user/message' ? e.data.content[0].text : e.data.message.content[0].text]),
      [
        ['user/message', 'analyze repo'],
        ['assistant/message', 'Checking files...'],
        ['user/message', 'also check tests'],
        ['assistant/message', 'Checked tests too!'],
      ],
    )
  } finally {
    await f.driver.dispose()
  }
})

test('Antigravity keeps next-step steer queued without interrupting when turn is finalizing (delivery: newTurn)', async () => {
  const f = createSteerFixture({
    harness: 'antigravity',
    onInspect: () => ({ delivery: 'newTurn' }),
  })
  try {
    const { runPromise } = f.startTurn('analyze repo')
    const started = await f.turnStarted

    f.pushNextStep('steer-agy-late', 'one more check')
    await f.waitUntil(() => f.calls.some(c => c.method === 'codexhost/thread/steering/inspect'))
    await new Promise(resolve => setTimeout(resolve, 30))

    assert.equal(f.calls.filter(c => c.method === 'turn/steer').length, 0)
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 0)
    assert.equal(f.inbox.nextStep.length, 1)
    assert.equal(f.inbox.nextStep[0].id, 'steer-agy-late')

    f.completeTurn(started)
    await runPromise
  } finally {
    await f.driver.dispose()
  }
})

test('native slash commands in next-step are never steered mid-turn', async () => {
  const f = createSteerFixture({ harness: 'codex' })
  try {
    const { runPromise } = f.startTurn('long task')
    const started = await f.turnStarted

    f.pushNextStep('cmd-compact', '/compact')
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(f.calls.filter(c => c.method === 'turn/steer').length, 0)
    assert.equal(f.inbox.nextStep.length, 1)
    assert.equal(f.inbox.nextStep[0].id, 'cmd-compact')

    f.completeTurn(started)
    await runPromise
  } finally {
    await f.driver.dispose()
  }
})
