import assert from 'node:assert/strict'
import test from 'node:test'
import { activate, __testing } from '../server.js'

const target = { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' }
const signal = new AbortController().signal

function createContext(options = {}) {
  const config = {
    baseUrl: 'https://revnovel.example/core/v1',
    autoApply: true,
    timeoutMs: 30_000,
    maxChars: 30_000,
    ...options.config,
  }
  const calls = { fetch: [], connections: [], logs: [] }
  const connectionConfig = {
    baseUrl: 'https://revnovel.example/core/v1',
    model: '',
    ...options.connectionConfig,
  }
  let postprocessor
  const logger = {
    child() { return logger },
    log(level, message, fields) { calls.logs.push({ level, message, fields }) },
    debug() {},
    info() {},
    warn() {},
    error() {},
  }
  const ctx = {
    logger,
    narrative: {
      registerPostprocessor(processor) {
        postprocessor = processor
        return { dispose() {} }
      },
    },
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
  }
  return {
    ctx,
    calls,
    postprocessor: () => postprocessor,
  }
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

test('registers the generic narrative postprocessor metadata', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  assert.equal(postprocessor().id, 'revnovel.narrative-rewriter/rewrite')
  assert.equal(postprocessor().label, '修改正文')
  assert.equal(postprocessor().description, '单独使用工具处理当前叙事正文')
})

test('automatic mode is opt-in and otherwise does not call the service', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { autoApply: false } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { calls.fetch.push(args); throw new Error('must not fetch') }
  try {
    const result = await postprocessor().process({ mode: 'automatic', text: '原稿', target, signal })
    assert.equal(result, undefined)
    assert.equal(calls.fetch.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('sends only the raw user content with stream enabled and returns SSE deltas', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"改写"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"正文"}}]}\n\n',
      'data: [DONE]\n\n',
    ])
  }
  try {
    const result = await postprocessor().process({ mode: 'manual', text: '原稿正文', target, nodeId: 'node-1', signal })
    assert.deepEqual(result, { text: '改写正文' })
    assert.equal(calls.fetch.length, 1)
    assert.equal(calls.fetch[0].url, 'https://revnovel.example/core/v1/chat/completions')
    assert.equal(calls.fetch[0].init.headers.Authorization, 'Bearer sk-rw-test')
    const body = JSON.parse(calls.fetch[0].init.body)
    assert.deepEqual(body, { messages: [{ role: 'user', content: '原稿正文' }], stream: true })
    assert.deepEqual(calls.connections[0], { connectionId: 'revnovel' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('automatic failures preserve the original text and report diagnostics', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })
  try {
    const result = await postprocessor().process({ mode: 'automatic', text: '原稿', target, signal })
    assert.equal(result.text, '原稿')
    assert.match(result.diagnostics[0].message, /HTTP 401: bad key/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('automatic multi-chunk failures preserve the original text with the failed chunk index', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = '甲'.repeat(6001)
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    if (calls.fetch.length === 1) {
      return sseResponse(['data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    return new Response(JSON.stringify({ error: { message: 'upstream failed' } }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const result = await postprocessor().process({ mode: 'automatic', text, target, signal })
    assert.equal(result.text, text)
    assert.match(result.diagnostics[0].message, /第 2\/3 段改写失败：HTTP 500: upstream failed/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('manual failures reject so the host can show the shared error notification', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })
  try {
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '原稿', target, nodeId: 'node-1', signal }),
      /HTTP 401: bad key/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('splits long prose into balanced chunks of at most 3000 UTF-16 units', () => {
  for (const [length, expectedChunks] of [[3000, 1], [3001, 2], [4500, 2], [6000, 2], [6001, 3], [9000, 3], [9001, 4]]) {
    const text = '字'.repeat(length)
    const chunks = __testing.splitRewriteText(text)
    assert.equal(chunks.length, expectedChunks, `length ${length}`)
    assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
    assert.ok(chunks.every(chunk => chunk.text.length <= __testing.MAX_CHUNK_CHARS), `length ${length}`)
  }
})

test('prefers a paragraph boundary near the balanced split point', () => {
  const first = '甲'.repeat(2100)
  const second = '乙'.repeat(3900)
  const text = `${first}\n\n${second}`
  const chunks = __testing.splitRewriteText(text)
  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].text, first)
  assert.equal(chunks[0].separatorAfter, '\n\n')
  assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
  assert.ok(chunks.every(chunk => chunk.text.length <= __testing.MAX_CHUNK_CHARS))
})

test('never cuts through a UTF-16 surrogate pair', () => {
  const text = '😀'.repeat(3001)
  const chunks = __testing.splitRewriteText(text)
  assert.equal(chunks.length, 3)
  assert.equal(chunks.map(chunk => chunk.text + chunk.separatorAfter).join(''), text)
  assert.ok(chunks.every(chunk => chunk.text.length <= __testing.MAX_CHUNK_CHARS))
  assert.ok(chunks.every(chunk => !hasLoneSurrogate(chunk.text) && !hasLoneSurrogate(chunk.separatorAfter)))
})

test('sends long text sequentially and concatenates the rewritten chunks', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = '甲'.repeat(6001)
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    const body = JSON.parse(init.body)
    assert.ok(body.messages[0].content.length <= 3000)
    return sseResponse([`data: {"choices":[{"delta":{"content":"改${calls.fetch.length}"}}]}\n\n`, 'data: [DONE]\n\n'])
  }
  try {
    const result = await postprocessor().process({ mode: 'manual', text, target, nodeId: 'node-1', signal })
    assert.equal(calls.fetch.length, 3)
    assert.equal(calls.connections.length, 1)
    assert.equal(calls.fetch.map(call => JSON.parse(call.init.body).messages[0].content).join(''), text)
    assert.deepEqual(result, { text: '改1改2改3' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('identifies the failed chunk without returning partial text', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    if (calls.fetch.length === 1) {
      return sseResponse(['data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n', 'data: [DONE]\n\n'])
    }
    return new Response(JSON.stringify({ error: { message: 'upstream failed' } }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '甲'.repeat(6001), target, nodeId: 'node-1', signal }),
      /第 2\/3 段改写失败：HTTP 500: upstream failed/,
    )
    assert.equal(calls.fetch.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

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

test('reports staged progress and logs chunk metadata without content', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    return sseResponse([`data: {"choices":[{"delta":{"content":"改${calls.fetch.length}"}}]}\n\n`, 'data: [DONE]\n\n'])
  }
  const progress = []
  try {
    const result = await postprocessor().process({
      mode: 'manual',
      text: '甲'.repeat(6001),
      target,
      nodeId: 'node-1',
      signal,
      reportProgress: value => progress.push(value),
    })
    assert.deepEqual(result, { text: '改1改2改3' })
    assert.deepEqual(progress[0], { message: '正在准备正文…' })
    assert.ok(progress.some(value => value.message === '第 1/3 段请求中…' && value.current === 1 && value.total === 3))
    assert.ok(progress.some(value => value.message.startsWith('第 1/3 段完成 · ')))
    assert.ok(progress.some(value => value.message === '第 3/3 段请求中…' && value.current === 3 && value.total === 3))
    assert.ok(progress.some(value => value.message === '正在合并 3 段结果…'))
    const plan = calls.logs.find(entry => entry.fields?.event === 'revnovel.rewrite.chunk_plan')
    assert.equal(plan.fields.data.chunkChars.length, 3)
    assert.equal(plan.fields.data.chunkChars.reduce((total, length) => total + length, 0), 6001)
    assert.ok(plan.fields.data.chunkChars.every(length => length <= __testing.MAX_CHUNK_CHARS))
    assert.equal(calls.logs.filter(entry => entry.fields?.event === 'revnovel.rewrite.chunk_completed').length, 3)
    assert.ok(!JSON.stringify(calls.logs).includes('甲甲甲'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('parses common SSE delta shapes and resolves the chat completions URL', async () => {
  assert.deepEqual(__testing.parseSseLine('data: {"delta":"甲"}'), { text: '甲' })
  assert.deepEqual(__testing.parseSseLine('data: {"text":"乙"}'), { text: '乙' })
  assert.deepEqual(__testing.parseSseLine('data: [DONE]'), { done: true })
  assert.equal(__testing.chatCompletionsUrl('https://example.test/core/v1/'), 'https://example.test/core/v1/chat/completions')
  assert.equal(__testing.chatCompletionsUrl('https://example.test/core/v1/chat/completions'), 'https://example.test/core/v1/chat/completions')
})
