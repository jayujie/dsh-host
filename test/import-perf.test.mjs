import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { parseConsoleRequest } from '../console-contract.mjs'
import { NativeSessionImporter } from '../native-session-import.mjs'

const ownershipMethod = 'codexhost/thread/ownership/list'

test('console contract accepts optional refresh on sessions action', () => {
  assert.deepEqual(parseConsoleRequest({ action: 'sessions', harnessId: 'claude-code', refresh: true }), {
    action: 'sessions', harnessId: 'claude-code', refresh: true,
  })
  assert.throws(() => parseConsoleRequest({ action: 'sessions', harnessId: 'claude-code', refresh: 'yes' }))
})

test('NativeSessionImporter passes external-only flags for non-codex, falls back on -32602, and caches list until refresh', async () => {
  const calls = []
  let rejectExternal = true
  const peer = {
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'thread/list') {
        if (rejectExternal && params.dshExternalOnly) {
          throw Object.assign(new Error('Invalid params'), { code: -32602 })
        }
        return { data: [{ id: 'cl-1', name: 'Claude Thread', cwd: 'D:\\work', updatedAt: 100, status: { type: 'idle' } }], nextCursor: null }
      }
      if (method === ownershipMethod) return { threads: [{ threadId: 'cl-1', owner: 'external', harnessId: 'claude-code' }] }
      if (method === 'codexhost/harness/session-import/list') {
        return { candidates: [{ nativeSessionId: 'n-1', title: 'Native 1', cwd: 'D:\\work', updatedAt: 1700000000000 }], total: 1 }
      }
      throw new Error(`Unexpected: ${method}`)
    },
  }
  const importer = new NativeSessionImporter({}, null, {})
  const first = await importer.list(peer, { harnessId: 'claude-code' })
  assert.equal(first.rows.length, 2)
  assert.equal(calls.filter(c => c.method === 'thread/list').length, 2, 'should retry without dshExternalOnly on -32602')
  assert.equal(calls[0].params.dshExternalOnly, true)
  assert.equal(calls[0].params.dshHarnessId, 'claude-code')
  assert.equal(calls[0].params.limit, 30)

  // Second call within TTL hits cache -> zero extra RPCs
  const callsBefore = calls.length
  const cached = await importer.list(peer, { harnessId: 'claude-code' })
  assert.equal(calls.length, callsBefore)
  assert.deepEqual(cached, first)

  // refresh: true bypasses cache and uses external-only fast path when Host supports it
  rejectExternal = false
  await importer.list(peer, { harnessId: 'claude-code', refresh: true })
  const latestThreadList = calls.filter(c => c.method === 'thread/list').at(-1)
  assert.equal(latestThreadList.params.dshExternalOnly, true)
  assert.equal(latestThreadList.params.dshHarnessId, 'claude-code')
})

test('NativeSessionImporter bounds cold .zstd title fallback to 12 newest sessions', async () => {
  let opened = 0
  const peer = {
    async request(method, params) {
      if (method === 'thread/list') return { data: [{ id: 't-missing', name: null, preview: 'raw', cwd: 'D:\\work', updatedAt: 10, status: { type: 'idle' } }], nextCursor: null }
      if (method === ownershipMethod) return { threads: [{ threadId: 't-missing', owner: 'codex' }] }
      throw new Error(`Unexpected: ${method}`)
    },
  }
  const stored = Array.from({ length: 40 }, (_, i) => ({
    header: { id: `session-${i}`, cwd: 'D:\\work', createdAt: i },
    updatedAt: i,
    revision: `r-${i}`,
  }))
  const openedIds = []
  const ctx = {
    agents: { list: () => [] },
    sessionPersistence: {
      async list() { return stored },
      async open(id) {
        opened++
        openedIds.push(id)
        return { async read() { return { events: [] } }, async close() {} }
      },
    },
  }
  await new NativeSessionImporter(ctx, null, {}).list(peer, { harnessId: 'codex' })
  assert.equal(opened, 12, 'should cap cold zstd fallback scans at 12 sessions')
  assert.ok(openedIds.includes('session-39'), 'should inspect newest sessions first')
  assert.ok(!openedIds.includes('session-0'), 'should not scan oldest sessions on cold fallback')
})

test('DhImports caches sessions per agent tab, keeps list visible during refresh, and sends refresh:true on reload', async () => {
  const source = (await readFile(new URL('../console-client.mjs', import.meta.url), 'utf8')).replace(/^import .*\r?\n/gm, '').replace(/^export /gm, '')
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && v !== false) })
  const values = [], dependencies = [], effects = []
  let cursor = 0, tree
  const api = vm.runInNewContext(`${source}\n;({DhImports})`, {
    h, DshConsoleButton: 'button', AGENT_ICONS: {}, consoleRemoteContribution: {},
    useState(initial) { const i = cursor++; if (!(i in values)) values[i] = initial; return [values[i], value => { values[i] = typeof value === 'function' ? value(values[i]) : value }] },
    useRef(initial) { const i = cursor++; return values[i] ??= { current: initial } },
    useEffect(fn, deps) { const i = cursor++; if (!dependencies[i] || deps.some((v, j) => v !== dependencies[i][j])) { effects.push(fn); dependencies[i] = deps } },
  })
  const requests = []
  let pendingRefresh
  const remote = {
    request(input) {
      requests.push(input)
      if (input.refresh) return new Promise(resolve => { pendingRefresh = resolve })
      return Promise.resolve({
        rows: [{ id: `${input.harnessId}-1`, kind: 'thread', title: `${input.harnessId} 会话`, cwd: 'D:/work', updatedAt: 100 }],
      })
    },
  }
  const render = () => { cursor = 0; tree = api.DhImports({ remote, openSession: async () => {} }); while (effects.length) effects.shift()(); return tree }
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); return render() }
  const nodes = (node = tree) => typeof node === 'object' && node ? [node, ...node.children.flatMap(child => nodes(child))] : []
  const text = node => typeof node === 'object' && node ? node.children.map(text).join('') : String(node ?? '')
  const button = label => nodes().find(n => n.type === 'button' && text(n) === label)

  render(); await settle()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].harnessId, 'codex')
  assert.match(text(tree), /codex 会话/)

  // Switch to Claude Code -> fetches once
  button('Claude Code').props.onClick(); render(); await settle()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].harnessId, 'claude-code')
  assert.match(text(tree), /claude-code 会话/)

  // Switch back to Codex -> instant cache hit, zero extra RPCs!
  button('Codex').props.onClick(); render(); await settle()
  assert.equal(requests.length, 2, 'switching back within staleMs should hit cache without refetching')
  assert.match(text(tree), /codex 会话/)

  // Click Refresh -> sends refresh: true AND keeps existing rows visible while loading
  button('刷新').props.onClick(); render(); render()
  assert.equal(requests.length, 3)
  assert.equal(requests[2].refresh, true)
  assert.match(text(tree), /codex 会话/, 'existing list stays visible while refreshing')
  assert.match(text(tree), /正在刷新/)
  pendingRefresh({ rows: [{ id: 'codex-2', kind: 'thread', title: 'codex 新会话', cwd: 'D:/work', updatedAt: 200 }] })
  await settle()
  assert.match(text(tree), /codex 新会话/)
})
