import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import {
  HANDOFF_RECORD,
  DEFAULT_HANDOFF_TOKEN_CAP,
  estimateHandoffTokens,
  isMissingNativeThreadError,
  extractCanonicalTimeline,
  readHandoffHistoryPage,
  composeAgentHandoff,
  composeNativeDshHandoffNote,
  sanitizeMessagesForNativeDsh,
  latestPendingHandoff,
  latestHandoffRecord,
} from '../native-agent-handoff.mjs'
import { HostCollaboration } from '../host-collaboration.mjs'
import { NativeSessionDriver, nativeThreadState } from '../native-session-driver.mjs'
import { HostConnectionError } from '../native-host-client.mjs'
import { BUSY_START_MESSAGE } from '../rejected-start.mjs'
import { foldHostContextBreakdown } from '../native-observations.mjs'
import { replyMapping } from '../native-replies.mjs'

function makeSession(id = 'session-switch-1', { cwd = 'D:/work/demo', origin = 'user', initialPreset = 'dsh-host-claude-code' } = {}) {
  const events = []
  let preset = initialPreset
  let boundary = { lastTurn: 0, openTurnStartSeq: null }
  const session = {
    id,
    header: { cwd, origin, agentPreset: initialPreset },
    snapshotEvents: () => [...events],
    append(type, data, extra = {}) {
      const event = {
        type,
        data,
        seq: events.length,
        time: 1_700_000_000_000 + events.length * 1000,
        ...(type.startsWith('plugin:') ? { ignorable: true } : {}),
        ...extra,
      }
      events.push(event)
      return event
    },
    get _events() { return events },
    get _preset() { return preset },
    set _preset(value) { preset = value },
    get _boundary() { return boundary },
    set _boundary(value) { boundary = value },
  }
  return session
}

function makeDriverFixture({ initialPreset = 'dsh-host-claude-code', origin = 'user', workspaceStatus = 'Branch: main\nStatus:\n M src/app.js', handoffTokenCap = DEFAULT_HANDOFF_TOKEN_CAP, requestHook } = {}) {
  const session = makeSession('session-switch-1', { origin, initialPreset })
  const calls = []
  const listeners = new Set()
  const hooks = new Map()
  let threadCounter = 0
  let turnCounter = 0

  const peer = {
    closed: new Promise(() => {}),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    close() {},
    async request(method, params) {
      calls.push({ method, params })
      if (requestHook) {
        const override = await requestHook(method, params, listeners)
        if (override !== undefined) return override
      }
      if (method === 'model/list') {
        return {
          data: [{
            model: 'gpt-6.2-sol',
            displayName: 'GPT-6.2 Sol',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'high',
          }],
        }
      }
      if (method === 'codexhost/harness/inspect') {
        if (params.harnessId === 'claude-code') {
          return {
            status: 'ready',
            catalog: {
              models: [{ ref: { id: 'claude-model-v1.b3B1cw' }, label: 'Opus 5.5', resolvedModelLabel: 'claude-opus-5-5', supportedThinkingOptionIds: ['high'] }],
              thinkingOptions: [{ id: 'high', label: 'High' }],
              defaultThinkingOptionId: 'high',
            },
            permissionModes: { modes: [{ id: 'bypassPermissions', label: 'Bypass' }], defaultModeId: 'bypassPermissions' },
          }
        }
        return {
          status: 'ready',
          catalog: {
            models: [{ ref: { id: 'gemini-4-neon' }, label: 'Gemini 4 Neon', resolvedModelLabel: 'gemini-4-neon', supportedThinkingOptionIds: ['high'] }],
            thinkingOptions: [{ id: 'high', label: 'High' }],
            defaultThinkingOptionId: 'high',
          },
          permissionModes: { modes: [{ id: 'dangerously-skip-permissions', label: 'Skip' }], defaultModeId: 'dangerously-skip-permissions' },
        }
      }
      if (method === 'thread/start') {
        const id = `thread-${++threadCounter}`
        return { thread: { id } }
      }
      if (method === 'thread/resume') {
        return { thread: { id: params.threadId } }
      }
      if (method === 'thread/read') {
        return { thread: { id: params.threadId, status: { type: 'idle' }, updatedAt: 100 } }
      }
      if (method === 'thread/turns/list') {
        return { data: [], nextCursor: null }
      }
      if (method.startsWith('codexhost/thread/') && method.endsWith('/select')) {
        return {}
      }
      if (method === 'codexhost/thread/usage/inspect') {
        return { usage: { inputTokens: 1200, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 300, totalTokens: 1500, contextUsedTokens: 1500, contextWindowTokens: 200000 } }
      }
      if (method === 'turn/start') {
        const turnId = `host-turn-${++turnCounter}`
        const replyText = `Reply from ${params.threadId} on ${turnId}`
        setImmediate(() => {
          for (const fn of listeners) {
            fn({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId, itemId: `m-${turnCounter}`, delta: replyText } })
            fn({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: { id: `m-${turnCounter}`, type: 'agentMessage', text: replyText } } })
            fn({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } } })
          }
        })
        return { turn: { id: turnId } }
      }
      if (method === 'thread/name/set') return {}
      throw new Error(`unexpected RPC: ${method}`)
    },
  }

  const helpers = {
    appendPluginRecord: (s, type, data) => s.append(type, data),
    agentEvents: () => ({ emit() {} }),
    AssistantStreamAccumulator: class {
      rows = []
      push(x) { this.rows.push(x); return x }
      snapshot() { return this.rows }
    },
    BlockAssembler: class {
      #blocks = []
      push(chunk) {
        if (chunk?.type === 'block-end' && chunk.block) this.#blocks.push(chunk.block)
      }
      blocks() { return [...this.#blocks] }
    },
    createUserMessage: msg => ({ id: `u-${session._events.length}`, role: 'user', ...msg }),
    createAssistantMessage: msg => ({ id: `a-${session._events.length}`, role: 'assistant', ...msg }),
    createToolResultMessage: msg => ({ id: `t-${session._events.length}`, role: 'tool', source: { kind: 'tool', callId: msg.callId }, toolCallId: msg.callId, content: msg.content, isError: msg.isError }),
  }

  const agent = {
    id: session.id,
    ctx: { scope: 'agent-ctx-1' },
    session,
    inbox: { nextStep: [], nextTurn: [], splice: () => [] },
    async runMaintenance(fn) { return fn() },
    cancel() {},
  }

  const recomposeCalls = []
  const ctx = {
    on(name, fn, opts) {
      const list = hooks.get(name) ?? []
      if (opts?.prepend) list.unshift(fn)
      else list.push(fn)
      hooks.set(name, list)
      return () => {}
    },
    effect() {},
    get() { return undefined },
    logger: { warn() {} },
    agents: {
      list: () => [agent],
      get: id => (id === agent.id ? agent : undefined),
      currentInitiator: () => agent,
      turnBoundaryOf: s => s._boundary,
    },
    agentPresets: {
      defaultId: 'research-lite',
      presetForSession: s => s._preset,
      async recompose(agentCtx, nextPreset) {
        recomposeCalls.push({ agentCtx, nextPreset })
        session._preset = nextPreset
        return { id: nextPreset }
      },
      async select(a, nextPreset) {
        if (a.session._boundary.openTurnStartSeq !== null || a.session._boundary.lastTurn > 0) {
          throw new Error('This session has already started')
        }
        a.session._preset = nextPreset
        a.session.append('agent-preset/selected', { agentPreset: nextPreset })
        return nextPreset
      },
    },
    sessionPersistence: { async flush() {} },
  }

  const driver = new NativeSessionDriver(ctx, helpers, {
    connect: async () => peer,
    turnTimeoutMs: 5000,
    cancelTimeoutMs: 50,
    handoffTokenCap,
    readWorkspaceStatus: async () => workspaceStatus,
  })
  driver.install()

  const invokeHook = async (name, payload, terminal) => {
    const list = hooks.get(name) ?? []
    const runAt = (i, current = payload) => (i === list.length ? Promise.resolve(terminal(current)) : list[i](current, nextArg => runAt(i + 1, nextArg === undefined ? current : nextArg)))
    return runAt(0, payload)
  }

  const runUserTurn = async (text, turnNum) => {
    session._boundary = { lastTurn: turnNum - 1, openTurnStartSeq: session._events.length }
    session.append('turn/start', { turn: turnNum })
    const msg = helpers.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const decision = await invokeHook('agent/pre-step', { agent, turn: turnNum, step: 1, messages: [msg], signal: new AbortController().signal }, p => ({ kind: 'enter', messages: p.messages }))
    session.append('turn/end', { turn: turnNum, reason: { kind: 'completed' } })
    session._boundary = { lastTurn: turnNum, openTurnStartSeq: null }
    return decision
  }

  return { driver, agent, session, calls, hooks, invokeHook, runUserTurn, helpers, ctx }
}

test('extractCanonicalTimeline anchors at latest compaction summary, collapses read-only tool bursts, and deduplicates native replies', () => {
  const session = makeSession()
  session.append('user/message', { content: [{ type: 'text', text: 'Initial goal: refactor auth middleware' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('user/message', { content: [{ type: 'text', text: 'DSH runtime noise' }], source: { kind: 'runtime-context' } })
  session.append('assistant/message', { message: { content: [{ type: 'text', text: 'Old reply before compaction' }], source: { kind: 'model', provider: 'dsh-host/claude-code', model: 'claude-opus-5-5' } } }, { surfaceOp: 'append' })
  session.append('plugin:dsh-host/compaction', { version: 1, harnessId: 'claude-code', threadId: 't1', turnId: 'turn1', compactionId: 'c1', phase: 'completed', summary: 'Compacted summary: auth.js migrated to JWT.' })
  session.append('user/message', { content: [{ type: 'text', text: 'Now update tests/auth.test.js and run npm test' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { content: [{ type: 'tool-call', id: 'dsh-host:2:r1', name: 'Read', arguments: JSON.stringify({ file_path: 'src/auth.js' }) }] } }, { surfaceOp: 'append' })
  session.append('tool/result', { message: { role: 'tool', toolCallId: 'dsh-host:2:r1', source: { kind: 'tool', callId: 'dsh-host:2:r1' }, content: [{ type: 'text', text: 'very long file content...' }], isError: false } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { content: [{ type: 'tool-call', id: 'dsh-host:2:r2', name: 'Grep', arguments: JSON.stringify({ pattern: 'verifyJwt' }) }] } }, { surfaceOp: 'append' })
  session.append('tool/result', { message: { role: 'tool', toolCallId: 'dsh-host:2:r2', source: { kind: 'tool', callId: 'dsh-host:2:r2' }, content: [{ type: 'text', text: 'src/auth.js:10' }], isError: false } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { content: [{ type: 'tool-call', id: 'dsh-host:2:e1', name: 'Edit', arguments: JSON.stringify({ file_path: 'tests/auth.test.js' }) }] } }, { surfaceOp: 'append' })
  session.append('tool/result', { message: { role: 'tool', toolCallId: 'dsh-host:2:e1', source: { kind: 'tool', callId: 'dsh-host:2:e1' }, content: [{ type: 'text', text: 'updated' }], isError: false } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { content: [{ type: 'tool-call', id: 'dsh-host:2:sh1', name: 'Bash', arguments: JSON.stringify({ command: 'npm test' }) }] } }, { surfaceOp: 'append' })
  session.append('tool/result', { message: { role: 'tool', toolCallId: 'dsh-host:2:sh1', source: { kind: 'tool', callId: 'dsh-host:2:sh1' }, content: [{ type: 'text', text: '12 passing' }], isError: false }, meta: { dshHost: { item: { exitCode: 0 } } } }, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { content: [{ type: 'text', text: 'Updated tests and all 12 pass.' }], source: { kind: 'model', provider: 'dsh-host/claude-code', model: 'claude-opus-5-5' } } }, { surfaceOp: 'append' })
  // Duplicate native reply should be ignored; unique autonomous reply should be included.
  session.append('plugin:dsh-host/native-message', { version: 1, harnessId: 'claude-code', threadId: 't1', hostTurnId: 't2', itemId: 'dup', revision: 1, text: 'Updated tests and all 12 pass.', status: 'completed' })
  session.append('plugin:dsh-host/native-message', { version: 1, harnessId: 'claude-code', threadId: 't1', hostTurnId: 't3', itemId: 'auto', revision: 1, text: 'Background verification also succeeded.', status: 'completed' })

  const timeline = extractCanonicalTimeline(session)
  assert.equal(timeline.firstUserRequest.text, 'Initial goal: refactor auth middleware')
  assert.equal(timeline.latestCompaction.summary, 'Compacted summary: auth.js migrated to JWT.')
  assert.equal(timeline.items.some(i => i.text.includes('Old reply before compaction')), false)
  assert.equal(timeline.items.some(i => i.text.includes('DSH runtime noise')), false)
  assert.ok(timeline.items.some(i => i.text.includes('Inspected (2 read-only calls): Read(src/auth.js), Grep(verifyJwt)')))
  assert.ok(timeline.items.some(i => i.text.includes('File edit [Edit] tests/auth.test.js -> ok')))
  assert.ok(timeline.items.some(i => i.text.includes('Command `npm test` (exit 0) -> ok')))
  assert.equal(timeline.items.filter(i => i.text.includes('Updated tests and all 12 pass.')).length, 1)
  assert.ok(timeline.items.some(i => i.text.includes('Background verification also succeeded.')))
})

test('composeAgentHandoff respects token budget, preserves original request and newest turns, and sanitizes Claude @file paths', () => {
  const session = makeSession()
  session.append('user/message', { content: [{ type: 'text', text: 'Goal: fix @src/parser.mjs bug' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  for (let i = 1; i <= 40; i++) {
    session.append('user/message', { content: [{ type: 'text', text: `Turn ${i} user details ` + 'alpha beta gamma '.repeat(40) }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    session.append('assistant/message', { message: { content: [{ type: 'text', text: `Turn ${i} assistant reply ` + 'delta epsilon zeta '.repeat(40) }] } }, { surfaceOp: 'append' })
  }

  const composed = composeAgentHandoff(session, {
    fromAgent: 'codex',
    toAgent: 'claude-code',
    cwd: 'D:/work/demo',
    tokenBudget: 2_500,
    workspaceStatus: 'Branch: main\nStatus:\n M src/parser.mjs',
  })

  assert.equal(composed.stats.truncated, true)
  assert.ok(composed.stats.omittedItems > 0)
  assert.ok(composed.stats.includedItems > 0)
  assert.ok(composed.stats.estimatedTokens <= 2_650, `expected within budget margin, got ${composed.stats.estimatedTokens}`)
  assert.match(composed.text, /<dsh-host-handoff>/)
  assert.match(composed.text, /## Original Request/)
  assert.match(composed.text, /Turn 40 assistant reply/)
  assert.match(composed.text, /omitted to fit the handoff budget/)
  // Leading @ before file path must be stripped when handing off to Claude Code.
  assert.equal(composed.text.includes('@src/parser.mjs'), false)
  assert.ok(composed.text.includes('src/parser.mjs'))
})

test('mid-session switch claude-code -> codex creates fresh thread, injects recomposed handoff once, and resumes normally on subsequent turns', async () => {
  const f = makeDriverFixture({ initialPreset: 'dsh-host-claude-code' })
  try {
    // Turn 1 on Claude Code
    await f.runUserTurn('Investigate memory leak in worker.js', 1)
    assert.equal(nativeThreadState(f.session).harnessId, 'claude-code')
    const claudeThreadId = nativeThreadState(f.session).threadId

    // Switch mid-session to Codex
    const preset = await f.driver.selectAgent(f.agent, 'codex')
    assert.equal(preset, 'dsh-host-codex')
    const pending = latestPendingHandoff(f.session, 'codex')
    assert.ok(pending)
    assert.equal(pending.fromAgent, 'claude-code')
    assert.equal(pending.toAgent, 'codex')
    assert.equal(pending.fromThreadId, claudeThreadId)

    // Recovery check right after switching (before Codex starts its thread) is clear, not HOST_OWNER_CONFLICT
    const rec = await f.driver.recovery(f.agent)
    assert.deepEqual(rec, { status: 'clear', reason: 'no-pending' })

    // Turn 2 on Codex: must start a fresh thread and inject recomposed context without polluting user/message
    await f.runUserTurn('Now apply the fix and add a regression test', 2)
    const codexState = nativeThreadState(f.session)
    assert.equal(codexState.harnessId, 'codex')
    assert.notEqual(codexState.threadId, claudeThreadId)
    assert.equal(codexState.handoffFromAgent, 'claude-code')
    assert.equal(codexState.handoffId, pending.handoffId)
    assert.equal(latestPendingHandoff(f.session), undefined)
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')

    const turnStarts = f.calls.filter(c => c.method === 'turn/start')
    assert.equal(turnStarts.length, 2)
    assert.equal(turnStarts[1].params.threadId, codexState.threadId)
    assert.equal(turnStarts[1].params.input.length, 2)
    assert.match(turnStarts[1].params.input[0].text, /<dsh-host-handoff>/)
    assert.match(turnStarts[1].params.input[0].text, /Claude Code to Codex/)
    assert.match(turnStarts[1].params.input[0].text, /Investigate memory leak in worker\.js/)
    assert.match(turnStarts[1].params.input[0].text, /Branch: main/)
    assert.equal(turnStarts[1].params.input[1].text, 'Now apply the fix and add a regression test')

    // Saved user/message stays clean (no handoff prelude stored inside user chat bubble)
    const savedUser2 = f.session._events.filter(e => e.type === 'user/message').at(-1)
    assert.equal(savedUser2.data.content[0].text, 'Now apply the fix and add a regression test')

    // Turn 3 on Codex: resumes same codex thread with NO handoff prelude re-injected
    await f.runUserTurn('Run the test suite', 3)
    const turnStartsAfter = f.calls.filter(c => c.method === 'turn/start')
    assert.equal(turnStartsAfter.length, 3)
    assert.equal(turnStartsAfter[2].params.threadId, codexState.threadId)
    assert.deepEqual(turnStartsAfter[2].params.input, [{ type: 'text', text: 'Run the test suite' }])
    assert.ok(f.calls.some(c => c.method === 'thread/resume' && c.params.threadId === codexState.threadId))
  } finally {
    await f.driver.dispose()
  }
})

test('switching away and back before sending cancels handoff and resumes original thread without creating a new one', async () => {
  const f = makeDriverFixture({ initialPreset: 'dsh-host-claude-code' })
  try {
    await f.runUserTurn('Hello Claude', 1)
    const origThread = nativeThreadState(f.session).threadId

    await f.driver.selectAgent(f.agent, 'codex')
    assert.equal(latestPendingHandoff(f.session, 'codex').fromAgent, 'claude-code')

    // Change mind to antigravity before sending -> supersedes pending handoff, keeping original fromAgent
    await f.driver.selectAgent(f.agent, 'antigravity')
    assert.equal(latestPendingHandoff(f.session, 'antigravity').fromAgent, 'claude-code')

    // Change mind back to claude-code before sending -> cancels handoff completely
    await f.driver.selectAgent(f.agent, 'claude-code')
    assert.equal(latestPendingHandoff(f.session), undefined)
    assert.equal(latestHandoffRecord(f.session).phase, 'cancelled')

    await f.runUserTurn('Still with Claude', 2)
    assert.equal(nativeThreadState(f.session).threadId, origThread)
    assert.equal(f.calls.filter(c => c.method === 'thread/start').length, 1)
    const turn2 = f.calls.filter(c => c.method === 'turn/start')[1]
    assert.deepEqual(turn2.params.input, [{ type: 'text', text: 'Still with Claude' }])
  } finally {
    await f.driver.dispose()
  }
})

test('round-trip switch claude-code -> deepseek-harness (runs turn) -> claude-code creates fresh Claude thread with DSH work and sanitizes foreign tools on DSH', async () => {
  const f = makeDriverFixture({ initialPreset: 'dsh-host-claude-code' })
  try {
    await f.runUserTurn('Inspect config.json', 1)
    const claudeThread1 = nativeThreadState(f.session).threadId
    // Simulate an external tool call recorded during Turn 1
    f.session.append('assistant/message', {
      turn: 1, step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'dsh-host:1:bash1', name: 'Bash', arguments: '{"command":"cat config.json"}' }],
      },
    }, { surfaceOp: 'append' })
    f.session.append('tool/result', {
      turn: 1, step: 1,
      message: { callId: 'dsh-host:1:bash1', content: [{ type: 'text', text: '{"port":3000}' }], isError: false },
    }, { surfaceOp: 'append' })

    // Switch to native DSH
    await f.driver.selectAgent(f.agent, 'deepseek-harness')
    assert.equal(f.session._preset, 'research-lite')
    assert.equal(latestPendingHandoff(f.session, 'deepseek-harness').fromAgent, 'claude-code')

    // Turn 2 runs on native DSH: agent/pre-step prepends handoff note and marks delivered
    const decision = await f.runUserTurn('Change port to 4000', 2)
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 2)
    assert.equal(decision.messages[0].source.kind, 'dsh-host-handoff')
    assert.match(decision.messages[0].content[0].text, /Switched from Claude Code to native DSH/)
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')

    // Verify llm/stream hook sanitizes foreign dsh-host:* tool calls (using real toolCallId shape)
    // and re-dispatches via ctx.get('llm').stream(nextOptions) even when waterfall terminal closes over original options
    const rawLlmMessages = [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect config.json' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'dsh-host:1:bash1', name: 'Bash', arguments: '{"command":"cat config.json"}' }] },
      { role: 'tool', toolCallId: 'dsh-host:1:bash1', source: { kind: 'tool', callId: 'dsh-host:1:bash1' }, content: [{ type: 'text', text: '{"port":3000}' }], isError: false },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Change port to 4000' }] },
    ]
    let capturedOptions
    let dispatchCount = 0
    const frozenRequest = Object.freeze({ sessionId: f.agent.id, messages: Object.freeze(rawLlmMessages), tools: [{ name: 'pwsh' }] })
    const simulateRealDshLlmStream = opts => {
      dispatchCount += 1
      const list = f.hooks.get('llm/stream') ?? []
      const runAt = i => (i === list.length ? (capturedOptions = opts, 'ok') : list[i](opts, () => runAt(i + 1)))
      return runAt(0)
    }
    f.ctx.get = key => (key === 'llm' ? { stream: simulateRealDshLlmStream } : undefined)
    simulateRealDshLlmStream(frozenRequest)
    assert.equal(dispatchCount, 2, 'must re-dispatch once via llm.stream(sanitizedOptions) without looping')
    assert.ok(capturedOptions)
    assert.equal(capturedOptions.messages.some(m => m.role === 'tool'), false)
    assert.equal(capturedOptions.messages[1].content[0].type, 'text')
    assert.match(capturedOptions.messages[1].content[0].text, /Previous external agent tool call: Bash/)
    assert.equal(capturedOptions.messages[2].role, 'user')
    assert.equal(capturedOptions.messages[2].source.kind, 'user')
    assert.match(capturedOptions.messages[2].content[0].text, /Previous external agent tool result/)

    // Record DSH assistant reply for Turn 2
    f.session.append('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Updated port to 4000 in config.json.' }] } }, { surfaceOp: 'append' })

    // Switch back to Claude Code after DSH did work: MUST start a fresh Claude thread, NOT resume stale claudeThread1!
    await f.driver.selectAgent(f.agent, 'claude-code')
    assert.equal(latestPendingHandoff(f.session, 'claude-code').fromAgent, 'deepseek-harness')
    await f.runUserTurn('Verify the port change', 3)
    const claudeState2 = nativeThreadState(f.session)
    assert.equal(claudeState2.harnessId, 'claude-code')
    assert.notEqual(claudeState2.threadId, claudeThread1, 'must not resume stale pre-DSH Claude thread')
    const turn3Input = f.calls.filter(c => c.method === 'turn/start').at(-1).params.input
    assert.match(turn3Input[0].text, /Updated port to 4000 in config\.json/)
  } finally {
    await f.driver.dispose()
  }
})

test('safety guards refuse switching while running, with unconfirmed pending turns, or for non-blank subagents', async () => {
  const f = makeDriverFixture({ initialPreset: 'dsh-host-claude-code' })
  try {
    await f.runUserTurn('Start work', 1)

    // Refuse while a turn is open
    f.session._boundary = { lastTurn: 1, openTurnStartSeq: 5 }
    await assert.rejects(f.driver.selectAgent(f.agent, 'codex'), err => err.code === 'HOST_AGENT_BUSY')
    f.session._boundary = { lastTurn: 1, openTurnStartSeq: null }

    // Refuse when previous external turn is unconfirmed (submitted)
    f.session.append('plugin:dsh-host/thread', {
      version: 1, sessionId: f.agent.id, phase: 'submitted', harnessId: 'claude-code', threadId: 'thread-1', localTurn: 2,
    })
    await assert.rejects(f.driver.selectAgent(f.agent, 'codex'), err => err.code === 'HOST_OUTCOME_UNKNOWN')
  } finally {
    await f.driver.dispose()
  }

  // Subagent cannot switch after turn 1
  const sub = makeDriverFixture({ initialPreset: 'dsh-host-codex', origin: 'subagent' })
  try {
    sub.session._boundary = { lastTurn: 1, openTurnStartSeq: null }
    await assert.rejects(sub.driver.selectAgent(sub.agent, 'claude-code'), err => err.code === 'HOST_AGENT_LOCKED')
  } finally {
    await sub.driver.dispose()
  }
})

test('foldHostContextBreakdown resets active context counters on delivered handoff', () => {
  let state = foldHostContextBreakdown(undefined, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'hello world '.repeat(200) }] } })
  assert.ok(state.activeMessageTokens > 100)
  state = foldHostContextBreakdown(state, {
    type: HANDOFF_RECORD,
    ignorable: true,
    seq: 10,
    data: {
      version: 1,
      handoffId: 'h-1',
      phase: 'delivered',
      fromAgent: 'claude-code',
      toAgent: 'codex',
      stats: { estimatedTokens: 450 },
    },
  })
  assert.equal(state.activeToolTokens, 0)
  assert.equal(state.activeMessageTokens, 450)
  assert.equal(state.lastCompactionSeq, 10)
})

test('sanitizeMessagesForNativeDsh preserves native DSH tool calls untouched while flattening foreign tool calls', () => {
  const nativeOnly = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_native_1', name: 'pwsh', arguments: '{"command":"ls"}' }] },
    { role: 'tool', callId: 'call_native_1', content: [{ type: 'text', text: 'a.txt' }] },
  ]
  assert.equal(sanitizeMessagesForNativeDsh(nativeOnly, [{ name: 'pwsh' }]), nativeOnly)

  const mixed = [
    ...nativeOnly,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'dsh-host:1:x', name: 'exec_command', arguments: '{"command":"git status"}' }, { type: 'reasoning', text: 'thinking', signature: 'sig-123' }] },
    { role: 'tool', callId: 'dsh-host:1:x', content: [{ type: 'text', text: 'clean' }], isError: false },
  ]
  const out = sanitizeMessagesForNativeDsh(mixed, [{ name: 'pwsh' }])
  assert.equal(out[0], nativeOnly[0])
  assert.equal(out[1], nativeOnly[1])
  assert.equal(out[2].content[0].type, 'text')
  assert.equal(out[2].content[1].signature, undefined)
  assert.equal(out[3].role, 'user')
  assert.match(out[3].content[0].text, /Previous external agent tool result/)
})

test('client NativeAgentControls unlocks Agent picker on idle non-blank sessions and native-handoff-client projects handoff cards', async () => {
  const handoffSource = (await readFile(new URL('../native-handoff-client.mjs', import.meta.url), 'utf8'))
    .replace(/^export /gm, '')
  const registered = []
  const handoffBindings = {
    h: (tag, props, ...children) => ({ tag, props, children }),
    useState: init => [init, () => {}],
    AGENT_ICONS: { codex: 'data:codex', 'claude-code': 'data:claude', antigravity: 'data:agy', 'deepseek-harness': 'data:dsh' },
  }
  const handoffApi = vm.runInNewContext(handoffSource + '\n;({installNativeHandoffClient,nativeHandoffFormat})', handoffBindings)
  const dispose = handoffApi.installNativeHandoffClient({
    uiConversation: { events: { register(def) { registered.push(def); return () => {} } } },
    slots: { inject: (_name, fn) => fn(), register: () => () => {} },
  })
  assert.equal(registered.length, 1)
  const def = registered[0]
  const pendingEvent = { type: 'plugin:dsh-host/handoff', seq: 5, time: 1000, data: { version: 1, handoffId: 'h1', phase: 'pending', fromAgent: 'claude-code', toAgent: 'codex' } }
  const deliveredEvent = { type: 'plugin:dsh-host/handoff', seq: 8, time: 2000, data: { version: 1, handoffId: 'h1', phase: 'delivered', fromAgent: 'claude-code', toAgent: 'codex', stats: { includedItems: 12, omittedItems: 3, estimatedTokens: 2400, tokenBudget: 16000, usedCompactionSummary: true } } }
  const cancelledEvent = { type: 'plugin:dsh-host/handoff', seq: 9, time: 3000, data: { version: 1, handoffId: 'h2', phase: 'cancelled', fromAgent: 'claude-code', toAgent: 'codex' } }

  const pendingNode = def.buildViewNode({ key: 'k1', id: 'h1', matches: [{ event: pendingEvent }] })
  assert.equal(pendingNode.visibility, 'visible')
  assert.match(pendingNode.data.headline, /Claude Code → Codex/)
  assert.match(pendingNode.data.subtitle, /下条消息/)

  const deliveredNode = def.buildViewNode({ key: 'k1', id: 'h1', matches: [{ event: pendingEvent }, { event: deliveredEvent }] })
  assert.equal(deliveredNode.visibility, 'visible')
  assert.match(deliveredNode.data.subtitle, /12 条上下文/)
  assert.match(deliveredNode.data.subtitle, /2\.4K tokens/)
  assert.match(deliveredNode.data.subtitle, /含压缩摘要/)

  const cancelledNode = def.buildViewNode({ key: 'k2', id: 'h2', matches: [{ event: cancelledEvent }] })
  assert.equal(cancelledNode.visibility, 'hidden')
  dispose()

  // Verify compiled client.js renders unlocked Agent picker when session is non-blank and idle,
  // opens a Yes/No confirmation modal on non-blank switches, and locks when running
  const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let loaded
  vm.runInNewContext(clientSource, { Symbol, window: { __ModuleLoader__: { load(value) { loaded = value } } } })
  const stateSlots = []
  let stateCursor = 0
  const resetRender = () => { stateCursor = 0 }
  const selectAgentCalls = []
  const mod = loaded.factory(name => {
    if (name === 'react') return {
      createElement: (...args) => args,
      useEffect: () => {},
      useMemo: value => value(),
      useRef: value => ({ current: value }),
      useState: init => {
        const idx = stateCursor++
        if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
        return [stateSlots[idx], next => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next }]
      },
      useSyncExternalStore: (_s, g) => g(),
    }
    if (name === 'react-dom') return { createPortal: x => x }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Menu() {}, RiskConfirmation() {} }
    throw new Error(`unexpected ${name}`)
  })
  const regs = []
  const binding = { ctx: { effect() {} } }
  const nativeModel = { component: () => 'M', options: {}, locale: 'model' }
  const ctx = {
    effect() {},
    inject(_n, cb) { cb({ inject: ctx.inject.bind(ctx), inputTriggers: { registerSource: () => () => {} }, effect: fn => fn(), slots: ctx.slots, sessions: ctx.sessions, uiConversation: { events: { register: () => () => {} } }, locale: ctx.locale, remoteAccess: ctx.remoteAccess, layout: {}, remote: { dshHost: { catalog: async () => ({ agentId: 'claude-code', status: 'ready', models: [], permissionModes: [], selection: {} }), selectAgent: async (_sid, id) => { selectAgentCalls.push(id); return `dsh-host-${id}` } }, dshHostConsole: {} } }) },
    locale: { register() {}, bind: () => key => key },
    sessions: { binding: () => binding, subagentAddress: () => undefined },
    remoteAccess: { whenAccess: () => [] },
    remote: { $mount: async () => () => {} },
    slots: {
      subscribe: () => () => {},
      inject: (_n, cb) => cb(),
      entriesOfSlot: name => (name === 'conversation.input.model' ? [nativeModel] : name === 'conversation.input.model.options' ? [] : name === 'tool.call.toolview' ? [] : name === 'conversation.composer.dock' ? [] : [{ component: () => null, options: {}, locale: 'x', inject: () => ({}) }]),
      register: (spec, component) => { regs.push({ spec, component }); return () => {} },
    },
  }
  await mod.apply(ctx)
  const right = regs.find(r => r.spec.id === 'dsh-host-agent-controls')
  const props = right.spec.inject('s1')
  const renderControls = ({ blank, running }) => {
    resetRender()
    return right.component({ ...props, useProjection: () => 'dsh-host-claude-code', useSession: fn => fn({ subagent: null }), useSessions: fn => fn({ byId: { s1: { blank, running } } }), useInput: () => ({ occurrences: [] }), t: k => k })
  }

  // Idle non-blank: picker is unlocked; selecting Codex opens confirm dialog instead of switching immediately
  const idleNonBlank = renderControls({ blank: false, running: false })
  const agentPickerIdle = idleNonBlank[3]
  assert.equal(agentPickerIdle[1].disabled, false, 'Agent picker should be enabled on idle non-blank sessions')
  assert.match(agentPickerIdle[1].title, /switchAgentHint/)
  assert.equal(idleNonBlank[6], null, 'No confirmation modal before choosing a target Agent')

  agentPickerIdle[1].onSelect('codex')
  assert.equal(selectAgentCalls.length, 0, 'Non-blank switch must ask for confirmation before calling selectAgent')

  // Dialog renders with Cancel (No) and Confirm (Yes) actions; clicking No keeps previous Agent
  const withDialog = renderControls({ blank: false, running: false })
  const dialogEl = withDialog[6]
  assert.ok(dialogEl, 'Confirmation modal should appear after selecting another Agent on non-blank session')
  assert.equal(dialogEl[1].fromAgent, 'claude-code')
  assert.equal(dialogEl[1].toAgent, 'codex')
  dialogEl[1].onCancel()
  const afterCancel = renderControls({ blank: false, running: false })
  assert.equal(afterCancel[6], null, 'Choosing No closes confirmation modal and keeps previous Agent')
  assert.equal(selectAgentCalls.length, 0)

  // Selecting Codex again and clicking Yes triggers selectAgent('codex')
  afterCancel[3][1].onSelect('codex')
  const withDialogAgain = renderControls({ blank: false, running: false })
  withDialogAgain[6][1].onConfirm()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selectAgentCalls, ['codex'])

  // Blank session: selecting another Agent switches immediately without confirmation modal
  const idleBlank = renderControls({ blank: true, running: false })
  idleBlank[3][1].onSelect('antigravity')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selectAgentCalls, ['codex', 'antigravity'])

  // Running session: picker must be disabled
  const runningNonBlank = renderControls({ blank: false, running: true })
  const agentPickerRunning = runningNonBlank[3]
  assert.equal(agentPickerRunning[1].disabled, true, 'Agent picker must be disabled while a turn is running')
  assert.equal(agentPickerRunning[1].title, 'switchWhileRunning')
})

test('mid-session switch deepseek-harness -> codex recomposes native DSH history into fresh Codex thread', async () => {
  const f = makeDriverFixture({ initialPreset: 'research-lite' })
  try {
    // Simulate a completed native DSH turn
    f.session.append('turn/start', { turn: 1 })
    f.session.append('user/message', { content: [{ type: 'text', text: 'Design a rate limiter in limiter.mjs' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    f.session.append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Drafted token bucket design for limiter.mjs.' }] } }, { surfaceOp: 'append' })
    f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    f.session._boundary = { lastTurn: 1, openTurnStartSeq: null }

    const preset = await f.driver.selectAgent(f.agent, 'codex')
    assert.equal(preset, 'dsh-host-codex')
    assert.equal(latestPendingHandoff(f.session, 'codex').fromAgent, 'deepseek-harness')

    await f.runUserTurn('Implement limiter.mjs now', 2)
    const state = nativeThreadState(f.session)
    assert.equal(state.harnessId, 'codex')
    assert.equal(state.handoffFromAgent, 'deepseek-harness')
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')

    const turnStart = f.calls.find(c => c.method === 'turn/start')
    assert.ok(turnStart)
    assert.match(turnStart.params.input[0].text, /DSH to Codex/)
    assert.match(turnStart.params.input[0].text, /Drafted token bucket design for limiter\.mjs/)
    assert.equal(turnStart.params.input[1].text, 'Implement limiter.mjs now')
  } finally {
    await f.driver.dispose()
  }
})

test('retry after pre-dispatch rejection reuses the empty handoff thread without leaking a duplicate thread and still delivers context', async () => {
  let failOnCodexOnce = false
  const f = makeDriverFixture({
    initialPreset: 'dsh-host-claude-code',
    async requestHook(method) {
      if (method === 'turn/start' && failOnCodexOnce) {
        failOnCodexOnce = false
        throw new HostConnectionError(-32072, BUSY_START_MESSAGE)
      }
      return undefined
    },
  })
  try {
    await f.runUserTurn('First turn on Claude', 1)
    await f.driver.selectAgent(f.agent, 'codex')
    const pendingId = latestPendingHandoff(f.session, 'codex').handoffId
    failOnCodexOnce = true

    // First attempt on Codex creates the handoff thread, then fails on busy-start rejection -> thread returns to ready, handoff remains pending
    await assert.rejects(f.runUserTurn('Second turn on Codex', 2))
    f.session._boundary = { lastTurn: 2, openTurnStartSeq: null }
    const afterFailState = nativeThreadState(f.session)
    assert.equal(afterFailState.harnessId, 'codex')
    assert.equal(afterFailState.phase, 'ready')
    assert.equal(afterFailState.handoffId, pendingId)
    assert.equal(latestPendingHandoff(f.session, 'codex')?.handoffId, pendingId, 'handoff stays pending when turn/start did not start')

    // Retry reuses the same empty Codex handoff thread (no second thread/start!) and delivers the handoff context
    await f.runUserTurn('Second turn on Codex (retry)', 3)
    assert.equal(f.calls.filter(c => c.method === 'thread/start').length, 2, 'only 1 Claude thread + 1 Codex handoff thread')
    assert.equal(nativeThreadState(f.session).threadId, afterFailState.threadId)
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')
    const retryTurn = f.calls.filter(c => c.method === 'turn/start').at(-1)
    assert.match(retryTurn.params.input[0].text, /<dsh-host-handoff>/)
    assert.match(retryTurn.params.input[0].text, /First turn on Claude/)
  } finally {
    await f.driver.dispose()
  }
})

test('isMissingNativeThreadError distinguishes definitive missing threads from transient transport/busy errors', () => {
  for (const msg of [
    'No conversation found with session ID: abc-123',
    'Thread not found',
    'session does not exist',
    'Native thread cannot be resumed',
    'Unknown thread id',
  ]) {
    assert.equal(isMissingNativeThreadError(new Error(msg)), true, `should match: ${msg}`)
  }
  for (const err of [
    new Error('disconnected'),
    new Error('request timed out'),
    new Error('503 Service Unavailable'),
    new Error('rate limit exceeded'),
    new HostConnectionError('HOST_REQUEST_TIMEOUT', 'Thread not found'),
    new HostConnectionError(-32072, BUSY_START_MESSAGE),
  ]) {
    assert.equal(isMissingNativeThreadError(err), false, `must not match transient error: ${err.message}`)
  }
})

test('timeline captures interrupted partial work and turn-failure diagnostics, and truncated handoff advertises read_handoff_history', () => {
  const session = makeSession()
  session.append('user/message', { content: [{ type: 'text', text: 'Migrate database schema' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('assistant/message', { interrupted: true, message: { content: [{ type: 'text', text: 'Partially wrote migration 001 before quota hit.' }] } }, { surfaceOp: 'append' })
  session.append('plugin:dsh-host/turn-failure', { version: 1, turn: 1, step: 1, harnessId: 'claude-code', threadId: 't1', hostTurnId: 'ht1', failure: { code: 'rate_limit', message: 'Five-hour quota exhausted' } })
  for (let i = 0; i < 30; i++) {
    session.append('user/message', { content: [{ type: 'text', text: `Step ${i} ` + 'padding words '.repeat(35) }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  }

  const timeline = extractCanonicalTimeline(session)
  assert.ok(timeline.items.some(item => item.kind === 'assistant' && item.interrupted === true))
  assert.ok(timeline.items.some(item => item.kind === 'failure' && item.text.includes('rate_limit') && item.text.includes('Five-hour quota exhausted')))

  const composed = composeAgentHandoff(session, {
    fromAgent: 'claude-code',
    toAgent: 'codex',
    tokenBudget: 2_000,
    includeHistoryToolHint: true,
  })
  assert.equal(composed.stats.truncated, true)
  assert.match(composed.text, /read_handoff_history/)

  const page = readHandoffHistoryPage(session, { offset: 0, limit: 5, query: 'quota' })
  assert.ok(page.total >= 2)
  assert.ok(page.items.some(item => item.text.includes('Five-hour quota exhausted')))
})

test('automatic resume-fallback rebuilds missing native thread with recomposed context and visible handoff record', async () => {
  let failResumeOnce = false
  const f = makeDriverFixture({
    initialPreset: 'dsh-host-claude-code',
    async requestHook(method) {
      if (method === 'thread/resume' && failResumeOnce) {
        failResumeOnce = false
        throw new Error('No conversation found with session ID: thread-1')
      }
      return undefined
    },
  })
  try {
    await f.runUserTurn('Build parser module', 1)
    const oldThreadId = nativeThreadState(f.session).threadId
    failResumeOnce = true

    // Turn 2 hits missing-thread on thread/resume -> auto-creates fresh thread + injects recomposed context
    await f.runUserTurn('Add edge-case tests', 2)
    const recoveredState = nativeThreadState(f.session)
    assert.equal(recoveredState.harnessId, 'claude-code')
    assert.notEqual(recoveredState.threadId, oldThreadId)
    const handoff = latestHandoffRecord(f.session)
    assert.equal(handoff.phase, 'delivered')
    assert.equal(handoff.reason, 'resume-fallback')
    assert.equal(handoff.fromAgent, 'claude-code')
    assert.equal(handoff.toAgent, 'claude-code')

    const turn2 = f.calls.filter(c => c.method === 'turn/start')[1]
    assert.equal(turn2.params.threadId, recoveredState.threadId)
    assert.match(turn2.params.input[0].text, /Session Recovery Handoff/)
    assert.match(turn2.params.input[0].text, /Build parser module/)
    assert.equal(turn2.params.input[1].text, 'Add edge-case tests')

    // Turn 3 resumes the rebuilt thread cleanly without re-injecting handoff
    await f.runUserTurn('Run linter', 3)
    const turn3 = f.calls.filter(c => c.method === 'turn/start')[2]
    assert.equal(turn3.params.threadId, recoveredState.threadId)
    assert.deepEqual(turn3.params.input, [{ type: 'text', text: 'Run linter' }])
  } finally {
    await f.driver.dispose()
  }
})

test('recovery detects thread-missing on submitted mapping and reconcile unlocks with same-engine rebuild handoff', async () => {
  let missingThread = false
  const f = makeDriverFixture({
    initialPreset: 'dsh-host-codex',
    async requestHook(method) {
      if (method === 'thread/read' && missingThread) {
        throw new Error('Thread not found')
      }
      return undefined
    },
  })
  try {
    await f.runUserTurn('Initial Codex task', 1)
    const origThread = nativeThreadState(f.session).threadId
    // Simulate a stuck submitted mapping whose upstream thread disappeared
    f.session.append('plugin:dsh-host/thread', {
      version: 1, sessionId: f.agent.id, phase: 'submitted', harnessId: 'codex', threadId: origThread, hostTurnId: 'lost-turn', localTurn: 2,
    })
    missingThread = true

    const check = await f.driver.recovery(f.agent)
    assert.equal(check.status, 'recoverable')
    assert.equal(check.reason, 'thread-missing')
    assert.match(check.expected, /^[a-f0-9]{64}$/)

    const unlocked = await f.driver.reconcile(f.agent, { expected: check.expected, acknowledgeStopped: true })
    assert.equal(unlocked.status, 'recovered')
    assert.equal(nativeThreadState(f.session).phase, 'ready')
    const pending = latestPendingHandoff(f.session, 'codex')
    assert.ok(pending)
    assert.equal(pending.reason, 'thread-missing')
    assert.equal(pending.fromAgent, 'codex')
    assert.equal(pending.toAgent, 'codex')

    // Next user turn starts a fresh Codex thread with recomposed context
    missingThread = false
    await f.runUserTurn('Continue after missing thread recovery', 3)
    assert.notEqual(nativeThreadState(f.session).threadId, origThread)
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')
    assert.equal(latestHandoffRecord(f.session).reason, 'thread-missing')
  } finally {
    await f.driver.dispose()
  }
})

test('restartThread schedules explicit same-engine Portable Restart and HostCollaboration serves read_handoff_history', async () => {
  const f = makeDriverFixture({ initialPreset: 'dsh-host-antigravity' })
  try {
    await f.runUserTurn('Analyze benchmark logs', 1)
    const oldThread = nativeThreadState(f.session).threadId

    const scheduled = await f.driver.restartThread(f.agent)
    assert.deepEqual(scheduled, { status: 'scheduled', agentId: 'antigravity' })
    assert.equal(latestPendingHandoff(f.session, 'antigravity').reason, 'manual-restart')
    assert.equal(replyMapping(f.agent, 'antigravity'), undefined, 'replyMapping must not track superseded old thread while manual-restart is pending')

    await f.runUserTurn('Summarize findings', 2)
    assert.notEqual(nativeThreadState(f.session).threadId, oldThread)
    assert.equal(latestHandoffRecord(f.session).phase, 'delivered')
    assert.equal(latestHandoffRecord(f.session).reason, 'manual-restart')
    const turn2 = f.calls.filter(c => c.method === 'turn/start')[1]
    assert.match(turn2.params.input[0].text, /Session Restart Handoff/)

    // Verify HostCollaboration serves session-scoped read_handoff_history without exposing extra tools in schemas
    const toolSet = { view: () => new Map(), dispose() {} }
    const collab = new HostCollaboration({
      subagents: { namesOf: () => ({ self: 'lead' }) },
      sessionPersistence: { async flush() {} },
      tools: { resolve: async () => toolSet, schemas: () => [], get: () => undefined },
    }, f.helpers)
    const lease = await collab.open({ agent: f.agent, turn: 2, step: 1, signal: new AbortController().signal })
    try {
      assert.deepEqual(lease.schemas, [])
      const res = await lease.call({ id: 'hist-1', name: 'read_handoff_history', arguments: { offset: 0, limit: 10, query: 'benchmark' } })
      assert.notEqual(res.isError, true)
      const parsed = JSON.parse(res.content[0].text)
      assert.ok(parsed.total >= 1)
      assert.ok(parsed.items.some(item => item.text.includes('Analyze benchmark logs')))
    } finally {
      await lease.close()
    }
  } finally {
    await f.driver.dispose()
  }
})
