import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { DshAntigravitySteerBridge, dshSetupAntigravitySteerBridge } from '../antigravity-steer.mjs'

async function startMockSteerServer(steer, token, expectedConversationId) {
  const calls = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/steer/pop' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ messages: [] }))
      return
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      calls.push(parsed)
      const result = steer.pop(parsed.event, parsed.conversationId, expectedConversationId)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    calls,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }),
  }
}

async function runHook(clientPath, event, env, stdinPayload) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [clientPath, event], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      try {
        assert.equal(code, 0, `hook exited non-zero (${code}): ${stderr}`)
        resolve(JSON.parse(stdout))
      } catch (err) {
        reject(err)
      }
    })
    child.stdin.end(JSON.stringify(stdinPayload))
  })
}

test('DshAntigravitySteerBridge manages flag, atomic pop, conversation mismatch, and Stop finalization', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-steer-unit-'))
  try {
    const bridge = new DshAntigravitySteerBridge(dir)
    assert.equal(bridge.canSteer, true)
    assert.equal(existsSync(bridge.flagPath), false)

    assert.equal(bridge.enqueue('   '), false)
    assert.equal(bridge.enqueue('steer one'), true)
    assert.equal(bridge.enqueue('steer two'), true)
    assert.equal(existsSync(bridge.flagPath), true)

    // Mismatched conversation must not consume messages.
    assert.deepEqual(bridge.pop('PreInvocation', 'other-conv', 'conv-1'), { messages: [] })
    assert.equal(existsSync(bridge.flagPath), true)

    // Matching conversation drains atomically and removes flag.
    assert.deepEqual(bridge.pop('PostInvocation', 'conv-1', 'conv-1'), { messages: ['steer one', 'steer two'] })
    assert.equal(existsSync(bridge.flagPath), false)
    assert.equal(bridge.canSteer, true)

    // Empty Stop pop finalizes the turn and rejects late steers.
    assert.deepEqual(bridge.pop('Stop', 'conv-1', 'conv-1'), { messages: [] })
    assert.equal(bridge.canSteer, false)
    assert.equal(bridge.enqueue('too late'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('steer-hook.cjs skips HTTP on empty PreInvocation/PostInvocation, injects userMessage, force_continues, and handles Stop', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-steer-hook-'))
  const token = 'a'.repeat(64)
  const bridgeEnv = { CODEXHOST_AGY_QUESTION_TOKEN: token }
  const steerBridge = new DshAntigravitySteerBridge(dir)
  const srv = await startMockSteerServer(steerBridge, token, 'conv-abc')
  try {
    const setup = await dshSetupAntigravitySteerBridge({
      directory: dir,
      port: srv.port,
      bridgeEnvironment: bridgeEnv,
      platform: process.platform,
    })
    assert.ok(setup.hooks['dsh-antigravity-steer'].PreInvocation)
    assert.ok(setup.hooks['dsh-antigravity-steer'].PostInvocation)
    assert.ok(setup.hooks['dsh-antigravity-steer'].Stop)

    // 1. Fast path: no flag => zero HTTP calls on PreInvocation/PostInvocation.
    assert.deepEqual(await runHook(setup.steer.clientPath, 'PreInvocation', bridgeEnv, { conversationId: 'conv-abc' }), {})
    assert.deepEqual(await runHook(setup.steer.clientPath, 'PostInvocation', bridgeEnv, { conversationId: 'conv-abc' }), {})
    assert.equal(srv.calls.length, 0)

    // 2. PostInvocation with pending steer => injectSteps + force_continue.
    assert.equal(steerBridge.enqueue('change output to MANGO'), true)
    assert.deepEqual(
      await runHook(setup.steer.clientPath, 'PostInvocation', bridgeEnv, { conversationId: 'conv-abc' }),
      { injectSteps: [{ userMessage: 'change output to MANGO' }], terminationBehavior: 'force_continue' },
    )
    assert.equal(srv.calls.length, 1)

    // 3. PreInvocation with pending steer => injectSteps without terminationBehavior.
    assert.equal(steerBridge.enqueue('also add tests'), true)
    assert.deepEqual(
      await runHook(setup.steer.clientPath, 'PreInvocation', bridgeEnv, { conversationId: 'conv-abc' }),
      { injectSteps: [{ userMessage: 'also add tests' }] },
    )

    // 4. Stop with pending steer => decision: continue.
    assert.equal(steerBridge.enqueue('one last check'), true)
    const stopContinue = await runHook(setup.steer.clientPath, 'Stop', bridgeEnv, { conversationId: 'conv-abc' })
    assert.equal(stopContinue.decision, 'continue')
    assert.match(stopContinue.reason, /one last check/)
    assert.equal(steerBridge.canSteer, true)

    // 5. Stop with empty queue => {} and marks canSteer = false.
    assert.deepEqual(await runHook(setup.steer.clientPath, 'Stop', bridgeEnv, { conversationId: 'conv-abc' }), {})
    assert.equal(steerBridge.canSteer, false)

    await setup.steer.dispose()
  } finally {
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})
