import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { activate, __testing } from '../server.js'

const REQUEST = { timelineId: 'timeline-1', branchId: 'branch-1', nodeId: 'node-1' }
const signal = new AbortController().signal

function createLogger(calls) {
  const logger = {
    child() { return logger },
    log(level, message, fields) { calls.logs.push({ level, message, fields }) },
    debug() {},
    info() {},
    warn() {},
    error() {},
  }
  return logger
}

function createContext(options = {}) {
  const config = {
    timeoutMs: 30_000,
    idleTimeoutMs: 30_000,
    chunkChars: 6_000,
    chunkConcurrency: 1,
    retryCount: 0,
    maxChars: 30_000,
    protectMarkup: true,
    ...options.config,
  }
  const calls = { fetch: [], connections: [], logs: [], reads: [], edits: [], rpcRegistrations: [] }
  const logger = createLogger(calls)
  const connectionConfig = {
    baseUrl: 'https://revnovel.example/core/v1',
    model: '',
    ...options.connectionConfig,
  }
  const headNodeId = options.headNodeId ?? 'node-head'
  const targetNodeId = options.nodeId ?? REQUEST.nodeId
  const targetText = options.text ?? '甲'.repeat(60)
  const headText = options.headText ?? targetText
  const handlers = new Map()
  const contextSignal = options.signal ?? signal

  const ctx = {
    logger,
    lifecycle: { signal: contextSignal },
    storage: {
      configs: {
        async get({ key }) {
          return Object.hasOwn(config, key) ? { value: config[key] } : null
        },
      },
    },
    connections: {
      async use(input, operation) {
        calls.connections.push(input)
        return await operation({
          profile: {
            id: 'connection-1',
            packageId: 'revnovel.narrative-rewriter',
            connectionId: 'revnovel',
            displayName: 'Revnovel',
            config: connectionConfig,
            credentialConfigured: true,
            authKind: 'fields',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          credential: { apiKey: options.apiKey ?? 'sk-rw-test' },
          updateCredential: async () => {},
        })
      },
    },
    network: {
      async fetch(input, init) {
        return await globalThis.fetch(input, init)
      },
    },
    rpc: {
      register(name, handler) {
        calls.rpcRegistrations.push(name)
        handlers.set(name, handler)
        return { dispose() { handlers.delete(name) } }
      },
    },
    timeline: {
      async run(target, work) {
        assert.deepEqual(target, {
          scope: 'timeline',
          timelineId: REQUEST.timelineId,
          branchId: REQUEST.branchId,
        })
        return await work({ target: { ...target, scope: 'timeline' }, signal: contextSignal })
      },
    },
    narrative: {
      async read(input) {
        calls.reads.push(input)
        if (input.selection?.throughNodeId) {
          if (options.missingTarget || input.selection.throughNodeId !== targetNodeId) {
            return {
              source: { timelineId: REQUEST.timelineId, branchId: REQUEST.branchId, throughNodeId: null, nodeIds: [], digest: 'target' },
              nodes: [],
              complete: true,
            }
          }
          return {
            source: {
              timelineId: REQUEST.timelineId,
              branchId: REQUEST.branchId,
              throughNodeId: targetNodeId,
              nodeIds: [targetNodeId],
              digest: 'target',
            },
            nodes: [{ id: targetNodeId, floor: 1, parentNodeId: null, content: targetText }],
            complete: true,
          }
        }
        if (options.emptyHead) {
          return {
            source: { timelineId: REQUEST.timelineId, branchId: REQUEST.branchId, throughNodeId: null, nodeIds: [], digest: 'empty' },
            nodes: [],
            complete: true,
          }
        }
        return {
          source: {
            timelineId: REQUEST.timelineId,
            branchId: REQUEST.branchId,
            throughNodeId: headNodeId,
            nodeIds: [headNodeId],
            digest: 'head',
          },
          nodes: [{ id: headNodeId, floor: 2, parentNodeId: null, content: headText }],
          complete: true,
        }
      },
      async editNode(input) {
        calls.edits.push(input)
        if (options.editError) throw options.editError
        return {
          headNodeId: options.editedHeadNodeId ?? input.expectedHeadNodeId,
          changesetId: options.changesetId ?? 'changeset-1',
        }
      },
    },
  }
  return {
    ctx,
    calls,
    rpc: (name = __testing.REWRITE_RPC_NAME) => handlers.get(name),
  }
}

async function registerRewrite(context) {
  await activate(context.ctx)
  const handler = context.rpc()
  assert.equal(typeof handler, 'function', 'rewrite RPC should be registered')
  return handler
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

function sseText(text) {
  return sseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    'data: [DONE]\n\n',
  ])
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true
      index++
    } else if (code >= 0xDC00 && code <= 0xDFFF) return true
  }
  return false
}

test('declares the 0.4.0 native manual rewrite manifest contract', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.equal(manifest.id, 'revnovel.narrative-rewriter')
  assert.equal(manifest.manifestVersion, 3)
  assert.equal(manifest.version, '0.4.0')
  const settingIds = new Set(manifest.contributes.settings.map(setting => setting.id))
  assert.equal(settingIds.has('autoApply'), false)
  for (const id of ['chunkChars', 'chunkConcurrency', 'retryCount', 'timeoutMs', 'idleTimeoutMs', 'maxChars', 'protectMarkup']) {
    assert.ok(settingIds.has(id), `missing setting ${id}`)
  }
  const connection = manifest.contributes.connections.find(item => item.id === 'revnovel')
  assert.equal(connection.configFields.find(field => field.id === 'baseUrl').defaultValue, 'https://revnovel.org/core/v1')
  assert.equal(connection.configFields.find(field => field.id === 'model').defaultValue, 'rewrite4-flash/中温')

  const server = manifest.modules.find(module => module.id === 'server')
  assert.deepEqual(server.capabilities, {
    'narrative.read': true,
    'narrative.write': true,
    'connections.use': true,
    'network.fetch': true,
  })
  assert.deepEqual(server.contributes.rpc, [{ name: __testing.REWRITE_RPC_NAME }])

  const client = manifest.modules.find(module => module.id === 'client')
  assert.equal(client.runtime, 'client')
  assert.equal(client.entry, './client.js')
  assert.deepEqual(client.capabilities, { 'ui.notify': true })
  assert.deepEqual(client.contributes.commands, [{
    id: 'revnovel.rewrite-message',
    title: 'Revnovel 修改正文',
    icon: 'sparkles',
  }])
  assert.deepEqual(client.contributes.actions, [{
    commandId: 'revnovel.rewrite-message',
    surface: 'narrative.message.actions',
    suggestedOrder: 100,
    when: { active: 'timeline', messageRole: 'assistant' },
  }])
})

test('registers the native rewrite RPC and validates request fields', async () => {
  const context = createContext()
  const rewrite = await registerRewrite(context)
  assert.ok(context.calls.rpcRegistrations.includes(__testing.REWRITE_RPC_NAME))
  await assert.rejects(() => rewrite(undefined), /timelineId, branchId, and nodeId/)
  await assert.rejects(() => rewrite({ timelineId: '', branchId: 'b', nodeId: 'n' }), /timelineId, branchId, and nodeId/)
  await assert.rejects(() => rewrite({ ...REQUEST, nodeId: '   ' }), /timelineId, branchId, and nodeId/)
  assert.equal(context.calls.reads.length, 0)
})

test('rewrites the requested node through connections and edits it natively', async () => {
  const text = '甲'.repeat(60)
  const context = createContext({ text, headNodeId: 'node-head' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"改写"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"正文"}}]}\n\n',
      'data: [DONE]\n\n',
    ])
  }
  try {
    const rewrite = await registerRewrite(context)
    const result = await rewrite(REQUEST)
    assert.deepEqual(result, {
      nodeId: 'node-1',
      headNodeId: 'node-head',
      changesetId: 'changeset-1',
      inputChars: 60,
      outputChars: 4,
    })
    assert.equal(context.calls.fetch.length, 1)
    assert.equal(context.calls.fetch[0].url, 'https://revnovel.example/core/v1/chat/completions')
    assert.equal(context.calls.fetch[0].init.headers.Authorization, 'Bearer sk-rw-test')
    assert.deepEqual(JSON.parse(context.calls.fetch[0].init.body), {
      messages: [{ role: 'user', content: text }],
      stream: true,
    })
    assert.deepEqual(context.calls.connections, [{ connectionId: 'revnovel' }])
    assert.deepEqual(context.calls.reads, [
      { selection: { kind: 'tail', count: 1 }, maxNodes: 1 },
      { selection: { kind: 'tail', count: 1, throughNodeId: 'node-1' }, maxNodes: 1 },
    ])
    assert.deepEqual(context.calls.edits, [{
      nodeId: 'node-1',
      expectedHeadNodeId: 'node-head',
      expectedRaw: text,
      content: '改写正文',
    }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejects short text without network access or narrative edit', async () => {
  const context = createContext({ text: '太短' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { context.calls.fetch.push(args); throw new Error('must not fetch') }
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /不足 60 字/)
    assert.equal(context.calls.fetch.length, 0)
    assert.equal(context.calls.edits.length, 0)
    assert.ok(context.calls.logs.some(entry =>
      entry.fields?.event === 'revnovel.rewrite.skipped' && entry.fields.data.reason === 'too_short'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejects whole input exceeding configured maxChars without network access', async () => {
  const context = createContext({ config: { maxChars: 1000 }, text: '甲'.repeat(1001) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { context.calls.fetch.push(args); throw new Error('must not fetch') }
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /超过 1000 字符/)
    assert.equal(context.calls.fetch.length, 0)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('leaves narrative untouched when rewrite fails', async () => {
  const context = createContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: 'bad key' } }, 401)
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /HTTP 401: bad key/)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('reports the failed chunk index and leaves narrative untouched', async () => {
  const context = createContext({ config: { chunkChars: 1000, retryCount: 0 }, text: '甲'.repeat(1600) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    if (context.calls.fetch.length === 1) return sseText('第一段')
    return jsonResponse({ error: { message: 'upstream failed' } }, 500)
  }
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /第 2\/2 段改写失败：HTTP 500: upstream failed/)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('maps consent_required responses to the human consent URL', async () => {
  const context = createContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({
    error: { message: '需要同意隐私披露声明', code: 'consent_required' },
  }, 403)
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(
      () => rewrite(REQUEST),
      error => /HTTP 403/.test(error.message)
        && /https:\/\/revnovel\.org\/keys/.test(error.message)
        && /consent_required/.test(error.message),
    )
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejects missing target nodes and empty branches without network access', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('must not fetch') }
  try {
    const missing = createContext({ missingTarget: true })
    const missingRewrite = await registerRewrite(missing)
    await assert.rejects(() => missingRewrite(REQUEST), /目标叙事节点不存在/)
    assert.equal(missing.calls.fetch.length, 0)
    assert.equal(missing.calls.edits.length, 0)

    const empty = createContext({ emptyHead: true })
    const emptyRewrite = await registerRewrite(empty)
    await assert.rejects(() => emptyRewrite(REQUEST), /当前叙事分支为空/)
    assert.equal(empty.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('reports a missing connection API key without network access', async () => {
  const context = createContext({ apiKey: '' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('must not fetch') }
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /缺少 API Key/)
    assert.equal(context.calls.fetch.length, 0)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('splits balanced chunks by Unicode code points up to the requested limit', () => {
  for (const [length, expectedChunks] of [[3000, 1], [3001, 2], [4500, 2], [6000, 2], [6001, 3], [9000, 3], [9001, 4]]) {
    const text = '字'.repeat(length)
    const chunks = __testing.splitRewriteText(text, 3000)
    assert.equal(chunks.length, expectedChunks, `length ${length}`)
    assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
    assert.ok(chunks.every(chunk => __testing.countChars(chunk.text) <= 3000), `length ${length}`)
  }
})

test('prefers a paragraph boundary near the balanced split point', () => {
  const first = '甲'.repeat(2100)
  const second = '乙'.repeat(3900)
  const text = `${first}\n\n${second}`
  const chunks = __testing.splitRewriteText(text, 3000)
  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].text, first)
  assert.equal(chunks[0].separatorAfter, '\n\n')
  assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
  assert.ok(chunks.every(chunk => __testing.countChars(chunk.text) <= 3000))
})

test('never cuts through a UTF-16 surrogate pair and counts emoji as one character', () => {
  assert.equal(__testing.countChars('😀甲'), 2)
  const text = '😀'.repeat(3001)
  const chunks = __testing.splitRewriteText(text, 3000)
  assert.equal(chunks.length, 2)
  assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
  assert.ok(chunks.every(chunk => __testing.countChars(chunk.text) <= 3000))
  assert.ok(chunks.every(chunk => !hasLoneSurrogate(chunk.text) && !hasLoneSurrogate(chunk.separatorAfter)))
})

test('sends long text sequentially and concatenates rewritten chunks', async () => {
  const text = '甲'.repeat(6001)
  const context = createContext({ config: { chunkChars: 3000, chunkConcurrency: 1 }, text })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    const body = JSON.parse(init.body)
    assert.ok(__testing.countChars(body.messages[0].content) <= 3000)
    return sseText(`改${context.calls.fetch.length}`)
  }
  try {
    const rewrite = await registerRewrite(context)
    const result = await rewrite(REQUEST)
    assert.equal(context.calls.fetch.length, 3)
    assert.equal(context.calls.connections.length, 1)
    assert.equal(context.calls.fetch.map(call => JSON.parse(call.init.body).messages[0].content).join(''), text)
    assert.equal(context.calls.edits[0].content, '改1改2改3')
    assert.equal(result.outputChars, 6)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('runs bounded concurrent chunks and still merges them in source order', async () => {
  const text = `${'甲'.repeat(2000)}${'乙'.repeat(2000)}${'丙'.repeat(2000)}丁`
  const context = createContext({ config: { chunkChars: 3000, chunkConcurrency: 3 }, text })
  const originalFetch = globalThis.fetch
  let active = 0
  let maxActive = 0
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    active++
    maxActive = Math.max(maxActive, active)
    const body = JSON.parse(init.body)
    await new Promise(resolve => setTimeout(resolve, 15))
    active--
    return sseText(`改${body.messages[0].content[0]}`)
  }
  try {
    const rewrite = await registerRewrite(context)
    await rewrite(REQUEST)
    assert.equal(context.calls.fetch.length, 3)
    assert.ok(maxActive >= 2, `expected concurrent requests, maxActive=${maxActive}`)
    assert.equal(context.calls.edits[0].content, '改甲改乙改丙')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('retries retryable failures per chunk and does not retry auth failures', async () => {
  const calls = { logs: [], fetch: [], connections: [] }
  const logger = createLogger(calls)
  let attempts = 0
  const fetchMock = async () => {
    attempts++
    if (attempts === 1) return jsonResponse({ error: { message: 'temporary' } }, 503)
    return sseText('重试成功')
  }
  const text = '甲'.repeat(60)
  const result = await __testing.rewriteInChunks({
    text,
    apiKey: 'sk-rw-test',
    baseUrl: 'https://revnovel.example/core/v1',
    model: '',
    fetch: fetchMock,
    mode: 'manual',
    timeoutMs: 1000,
    idleTimeoutMs: 1000,
    chunkChars: 6000,
    chunkConcurrency: 1,
    retryCount: 1,
    protectMarkup: true,
    signal,
    logger,
    sleep: async () => {},
  })
  assert.equal(result, '重试成功')
  assert.equal(attempts, 2)
  assert.equal(calls.logs.filter(entry => entry.fields?.event === 'revnovel.rewrite.chunk_retry').length, 1)

  let authAttempts = 0
  await assert.rejects(
    () => __testing.rewriteInChunks({
      text,
      apiKey: 'sk-rw-test',
      baseUrl: 'https://revnovel.example/core/v1',
      model: '',
      fetch: async () => {
        authAttempts++
        return jsonResponse({ error: { message: 'bad key' } }, 401)
      },
      mode: 'manual',
      timeoutMs: 1000,
      idleTimeoutMs: 1000,
      chunkChars: 6000,
      chunkConcurrency: 1,
      retryCount: 3,
      protectMarkup: true,
      signal,
      logger,
      sleep: async () => {},
    }),
    /HTTP 401: bad key/,
  )
  assert.equal(authAttempts, 1)
})

test('enforces idle and total request deadlines with explicit timeout errors', async () => {
  const neverRespondingFetch = (_url, init) => new Promise((_resolve, reject) => {
    const requestSignal = init?.signal
    const fail = () => reject(requestSignal.reason instanceof Error ? requestSignal.reason : new DOMException('aborted', 'AbortError'))
    if (!requestSignal) return
    if (requestSignal.aborted) fail()
    else requestSignal.addEventListener('abort', fail, { once: true })
  })
  const baseInput = {
    apiKey: 'sk-rw-test',
    baseUrl: 'https://revnovel.example/core/v1',
    text: '甲'.repeat(60),
    fetch: neverRespondingFetch,
    signal,
  }
  await assert.rejects(
    () => __testing.rewriteText({ ...baseInput, timeoutMs: 5000, idleTimeoutMs: 20 }),
    error => error.code === 'timeout' && error.timeoutKind === 'idle',
  )
  await assert.rejects(
    () => __testing.rewriteText({ ...baseInput, timeoutMs: 20, idleTimeoutMs: 5000 }),
    error => error.code === 'timeout' && error.timeoutKind === 'total',
  )
})

test('parses reasoning_content separately, tolerates keepalive/comments, and cancels early DONE streams', async () => {
  const context = createContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    ': keepalive\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
    'data: {"choices":[{"delta":\ndata: {"content":"正文"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  try {
    const rewrite = await registerRewrite(context)
    await rewrite(REQUEST)
    assert.equal(context.calls.edits[0].content, '正文')
  } finally {
    globalThis.fetch = originalFetch
  }

  let cancelled = false
  const encoder = new TextEncoder()
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n'))
    },
    cancel() { cancelled = true },
  }), { headers: { 'content-type': 'text/event-stream' } })
  assert.equal(await __testing.readSseText(response, new AbortController().signal), '好')
  assert.equal(cancelled, true)
})

test('raises stream error payloads instead of editing the narrative', async () => {
  const context = createContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    'data: {"error":{"message":"boom","code":"bad_request"}}\n\n',
  ])
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /流式错误.*boom/)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('protects known markup blocks and reattaches them unchanged', async () => {
  const text = `${'甲'.repeat(70)}<scene_card>状态卡</scene_card>${'乙'.repeat(70)}<SUOT>[选项]</SUOT>`
  const context = createContext({ text })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    const body = JSON.parse(init.body)
    return sseText(`改${body.messages[0].content[0]}`)
  }
  try {
    const rewrite = await registerRewrite(context)
    await rewrite(REQUEST)
    assert.equal(context.calls.fetch.length, 2)
    const sent = context.calls.fetch.map(call => JSON.parse(call.init.body).messages[0].content)
    assert.deepEqual(sent, ['甲'.repeat(70), '乙'.repeat(70)])
    assert.ok(sent.every(value => !value.includes('<scene_card>') && !value.includes('<SUOT>')))
    assert.equal(context.calls.edits[0].content, `改甲<scene_card>状态卡</scene_card>改乙<SUOT>[选项]</SUOT>`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('recognizes protected segment boundaries and rejects markup-only input', async () => {
  const segments = __testing.splitProtectedSegments('好的，这是你需求的最终输出：\n\n```js\nconst x = 1\n```\n正文')
  assert.equal(segments[0].kind, 'protected')
  assert.match(segments[0].text, /^好的，这是你需求的最终输出/)
  assert.ok(segments[0].text.includes('```js'))
  assert.ok(segments.some(segment => segment.kind === 'text' && segment.text.includes('正文')))

  const markupOnly = `<scene_card>${'状'.repeat(100)}</scene_card>短`
  const context = createContext({ text: markupOnly })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { context.calls.fetch.push(args); throw new Error('must not fetch') }
  try {
    const rewrite = await registerRewrite(context)
    await assert.rejects(() => rewrite(REQUEST), /可改写的纯正文不足 60 字/)
    assert.equal(context.calls.fetch.length, 0)
    assert.equal(context.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }

  const unprotected = __testing.buildRewritePlan('甲'.repeat(60) + '<SUOT>[选项]</SUOT>', {
    chunkChars: 6000,
    protectMarkup: false,
  })
  assert.equal(unprotected.jobs.length, 1)
  assert.match(unprotected.jobs[0].text, /<SUOT>/)
})

test('validates Cloud Core endpoint paths and URL helpers', () => {
  assert.equal(__testing.resolveBaseUrl('https://revnovel.org/core/v1/'), 'https://revnovel.org/core/v1')
  assert.equal(__testing.resolveBaseUrl('https://revnovel.org/core/v1/chat/completions'), 'https://revnovel.org/core/v1/chat/completions')
  assert.equal(__testing.resolveBaseUrl('http://127.0.0.1:8893/v1'), 'http://127.0.0.1:8893/v1')
  assert.throws(() => __testing.resolveBaseUrl('https://revnovel.org/v1'), /core\/v1/)
  assert.throws(() => __testing.resolveBaseUrl('https://revnovel.org/rw/v1'), /rw\/v1/)
  assert.equal(__testing.chatCompletionsUrl('https://example.test/core/v1/'), 'https://example.test/core/v1/chat/completions')
  assert.equal(__testing.chatCompletionsUrl('https://example.test/core/v1/chat/completions'), 'https://example.test/core/v1/chat/completions')
  assert.equal(__testing.modelsUrl('https://revnovel.org/core/v1'), 'https://revnovel.org/core/v1/models')
  assert.equal(__testing.modelsUrl('https://revnovel.org/core/v1/chat/completions'), 'https://revnovel.org/core/v1/models')
})

test('validates the configured model against /core/v1/models and does not block when models are unavailable', async () => {
  const originalFetch = globalThis.fetch
  const urls = []
  const validated = createContext({ connectionConfig: { model: 'rewrite4-flash/中温' } })
  globalThis.fetch = async (url, init) => {
    urls.push(String(url))
    validated.calls.fetch.push({ url: String(url), init })
    if (String(url).endsWith('/models')) {
      return jsonResponse({ object: 'list', data: [{ id: 'rewrite4-flash/中温' }, { id: 'rewrite4-flash/低温' }] })
    }
    return sseText('校验通过')
  }
  try {
    const rewrite = await registerRewrite(validated)
    await rewrite(REQUEST)
    assert.equal(validated.calls.edits[0].content, '校验通过')
    assert.deepEqual(urls, [
      'https://revnovel.example/core/v1/models',
      'https://revnovel.example/core/v1/chat/completions',
    ])
    assert.equal(JSON.parse(validated.calls.fetch[1].init.body).model, 'rewrite4-flash/中温')
  } finally {
    globalThis.fetch = originalFetch
  }

  const invalid = createContext({ connectionConfig: { model: 'rewrite4-flash/超温' } })
  let invalidRequests = 0
  globalThis.fetch = async () => {
    invalidRequests++
    return jsonResponse({ data: [{ id: 'rewrite4-flash/中温' }] })
  }
  try {
    const rewrite = await registerRewrite(invalid)
    await assert.rejects(() => rewrite(REQUEST), /不在 Revnovel 可用列表/)
    assert.equal(invalidRequests, 1)
    assert.equal(invalid.calls.edits.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }

  const unavailable = createContext({ connectionConfig: { model: 'rewrite4-flash/中温' } })
  let unavailableRequests = 0
  globalThis.fetch = async (url) => {
    unavailableRequests++
    if (String(url).endsWith('/models')) return new Response('not found', { status: 404 })
    return sseText('仍可改写')
  }
  try {
    const rewrite = await registerRewrite(unavailable)
    await rewrite(REQUEST)
    assert.equal(unavailable.calls.edits[0].content, '仍可改写')
    assert.equal(unavailableRequests, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('logs chunk metadata without content or secrets', async () => {
  const context = createContext({ config: { chunkChars: 3000, chunkConcurrency: 1 }, text: '甲'.repeat(6001) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    context.calls.fetch.push({ url: String(url), init })
    const body = JSON.parse(init.body)
    assert.ok(__testing.countChars(body.messages[0].content) <= 3000)
    return sseText(`改${context.calls.fetch.length}`)
  }
  try {
    const rewrite = await registerRewrite(context)
    await rewrite(REQUEST)
    assert.equal(context.calls.edits[0].content, '改1改2改3')
    const plan = context.calls.logs.find(entry => entry.fields?.event === 'revnovel.rewrite.chunk_plan')
    assert.equal(plan.fields.data.chunkChars.length, 3)
    assert.equal(plan.fields.data.chunkChars.reduce((total, length) => total + length, 0), 6001)
    assert.ok(plan.fields.data.chunkChars.every(length => length <= 3000))
    assert.equal(context.calls.logs.filter(entry => entry.fields?.event === 'revnovel.rewrite.chunk_completed').length, 3)
    const serializedLogs = JSON.stringify(context.calls.logs)
    assert.ok(!serializedLogs.includes('甲甲甲'))
    assert.ok(!serializedLogs.includes('sk-rw-test'))
    assert.ok(!serializedLogs.includes('改1改2'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('accepts line-oriented SSE data without blank event separators', async () => {
  const context = createContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"逐"}}]}\n',
    'data: {"choices":[{"delta":{"content":"行"}}]}\n',
    'data: [DONE]\n',
  ])
  try {
    const rewrite = await registerRewrite(context)
    await rewrite(REQUEST)
    assert.equal(context.calls.edits[0].content, '逐行')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('parses common SSE delta shapes, stream errors, and model list payloads', () => {
  assert.deepEqual(__testing.parseSseLine('data: {"delta":"甲"}'), { text: '甲' })
  assert.deepEqual(__testing.parseSseLine('data: {"text":"乙"}'), { text: '乙' })
  assert.deepEqual(
    __testing.parseSseLine('data: {"choices":[{"delta":{"content":"正","reasoning_content":"思"}}]}'),
    { text: '正', reasoning: '思' },
  )
  assert.deepEqual(__testing.parseSseLine('data: [DONE]'), { done: true })
  assert.deepEqual(
    __testing.parseSseLine('data: {"error":{"message":"bad","code":"bad_request"}}'),
    { error: 'bad', code: 'bad_request' },
  )
  assert.deepEqual(
    __testing.extractModelIds({ data: [{ id: 'rewrite4-flash/中温' }, { id: 'rewrite4-flash/低温' }] }),
    ['rewrite4-flash/中温', 'rewrite4-flash/低温'],
  )
})
