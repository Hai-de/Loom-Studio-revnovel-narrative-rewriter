import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { activate, __testing } from '../server.js'

const target = { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' }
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
    autoApply: true,
    timeoutMs: 30_000,
    idleTimeoutMs: 30_000,
    chunkChars: 6_000,
    chunkConcurrency: 1,
    retryCount: 0,
    maxChars: 30_000,
    protectMarkup: true,
    ...options.config,
  }
  const calls = { fetch: [], connections: [], logs: [] }
  const logger = createLogger(calls)
  const connectionConfig = {
    baseUrl: 'https://revnovel.example/core/v1',
    model: '',
    ...options.connectionConfig,
  }
  let postprocessor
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

test('declares the 0.3.0 manifest contract', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.equal(manifest.id, 'revnovel.narrative-rewriter')
  assert.equal(manifest.version, '0.3.0')
  const settingIds = new Set(manifest.contributes.settings.map(setting => setting.id))
  for (const id of ['autoApply', 'chunkChars', 'chunkConcurrency', 'retryCount', 'timeoutMs', 'idleTimeoutMs', 'maxChars', 'protectMarkup']) {
    assert.ok(settingIds.has(id), `missing setting ${id}`)
  }
  const connection = manifest.contributes.connections.find(item => item.id === 'revnovel')
  assert.equal(connection.configFields.find(field => field.id === 'baseUrl').defaultValue, 'https://revnovel.org/core/v1')
  assert.equal(connection.configFields.find(field => field.id === 'model').defaultValue, 'rewrite4-flash/中温')
  assert.deepEqual(manifest.modules[0].capabilities, {
    'narrative.postprocess': true,
    'connections.use': true,
    'network.fetch': true,
  })
})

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
  const text = '甲'.repeat(60)
  try {
    const result = await postprocessor().process({ mode: 'manual', text, target, nodeId: 'node-1', signal })
    assert.deepEqual(result, { text: '改写正文' })
    assert.equal(calls.fetch.length, 1)
    assert.equal(calls.fetch[0].url, 'https://revnovel.example/core/v1/chat/completions')
    assert.equal(calls.fetch[0].init.headers.Authorization, 'Bearer sk-rw-test')
    const body = JSON.parse(calls.fetch[0].init.body)
    assert.deepEqual(body, { messages: [{ role: 'user', content: text }], stream: true })
    assert.deepEqual(calls.connections[0], { connectionId: 'revnovel' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('skips text shorter than the 60 character cloud minimum without calling the service', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { calls.fetch.push(args); throw new Error('must not fetch') }
  try {
    const automatic = await postprocessor().process({ mode: 'automatic', text: '太短', target, signal })
    assert.equal(automatic.text, '太短')
    assert.match(automatic.diagnostics[0].message, /不足 60 字/)
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '太短', target, nodeId: 'node-1', signal }),
      /不足 60 字/,
    )
    assert.equal(calls.fetch.length, 0)
    assert.ok(calls.logs.some(entry => entry.fields?.event === 'revnovel.rewrite.skipped' && entry.fields.data.reason === 'too_short'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejects whole input exceeding the configured maxChars before network access', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { maxChars: 1000 } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { calls.fetch.push(args); throw new Error('must not fetch') }
  const text = '甲'.repeat(1001)
  try {
    const result = await postprocessor().process({ mode: 'automatic', text, target, signal })
    assert.equal(result.text, text)
    assert.match(result.diagnostics[0].message, /超过 1000 字符/)
    assert.equal(calls.fetch.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('automatic failures preserve the original text and report diagnostics', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: 'bad key' } }, 401)
  const text = '甲'.repeat(60)
  try {
    const result = await postprocessor().process({ mode: 'automatic', text, target, signal })
    assert.equal(result.text, text)
    assert.match(result.diagnostics[0].message, /HTTP 401: bad key/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('automatic multi-chunk failures preserve the original text with the failed chunk index', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { chunkChars: 1000, retryCount: 0 } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = '甲'.repeat(1600)
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    if (calls.fetch.length === 1) return sseText('第一段')
    return jsonResponse({ error: { message: 'upstream failed' } }, 500)
  }
  try {
    const result = await postprocessor().process({ mode: 'automatic', text, target, signal })
    assert.equal(result.text, text)
    assert.match(result.diagnostics[0].message, /第 2\/2 段改写失败：HTTP 500: upstream failed/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('manual failures reject so the host can show the shared error notification', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ error: { message: 'bad key' } }, 401)
  try {
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal }),
      /HTTP 401: bad key/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('maps consent_required responses to the human consent URL', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({
    error: { message: '需要同意隐私披露声明', code: 'consent_required' },
  }, 403)
  try {
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal }),
      error => /HTTP 403/.test(error.message)
        && /https:\/\/revnovel\.org\/keys/.test(error.message)
        && /consent_required/.test(error.message),
    )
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

test('sends long text sequentially and concatenates the rewritten chunks', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { chunkChars: 3000, chunkConcurrency: 1 } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = '甲'.repeat(6001)
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    const body = JSON.parse(init.body)
    assert.ok(__testing.countChars(body.messages[0].content) <= 3000)
    return sseText(`改${calls.fetch.length}`)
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

test('runs bounded concurrent chunks and still merges them in source order', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { chunkChars: 3000, chunkConcurrency: 3 } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = `${'甲'.repeat(2000)}${'乙'.repeat(2000)}${'丙'.repeat(2000)}丁`
  let active = 0
  let maxActive = 0
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    active++
    maxActive = Math.max(maxActive, active)
    const body = JSON.parse(init.body)
    await new Promise(resolve => setTimeout(resolve, 15))
    active--
    return sseText(`改${body.messages[0].content[0]}`)
  }
  try {
    const result = await postprocessor().process({ mode: 'manual', text, target, nodeId: 'node-1', signal })
    assert.equal(calls.fetch.length, 3)
    assert.ok(maxActive >= 2, `expected concurrent requests, maxActive=${maxActive}`)
    assert.equal(result.text, '改甲改乙改丙')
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
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    ': keepalive\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
    'data: {"choices":[{"delta":\ndata: {"content":"正文"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  try {
    const result = await postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal })
    assert.deepEqual(result, { text: '正文' })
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

test('raises stream error payloads instead of returning an empty body', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    'data: {"error":{"message":"boom","code":"bad_request"}}\n\n',
  ])
  try {
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal }),
      /流式错误.*boom/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('protects known markup blocks and reattaches them unchanged', async () => {
  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const text = `${'甲'.repeat(70)}<scene_card>状态卡</scene_card>${'乙'.repeat(70)}<SUOT>[选项]</SUOT>`
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    const body = JSON.parse(init.body)
    return sseText(`改${body.messages[0].content[0]}`)
  }
  try {
    const result = await postprocessor().process({ mode: 'manual', text, target, nodeId: 'node-1', signal })
    assert.equal(calls.fetch.length, 2)
    const sent = calls.fetch.map(call => JSON.parse(call.init.body).messages[0].content)
    assert.deepEqual(sent, ['甲'.repeat(70), '乙'.repeat(70)])
    assert.ok(sent.every(value => !value.includes('<scene_card>') && !value.includes('<SUOT>')))
    assert.equal(result.text, `改甲<scene_card>状态卡</scene_card>改乙<SUOT>[选项]</SUOT>`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('recognizes protected segment boundaries and skips when remaining prose is too short', async () => {
  const segments = __testing.splitProtectedSegments('好的，这是你需求的最终输出：\n\n```js\nconst x = 1\n```\n正文')
  assert.equal(segments[0].kind, 'protected')
  assert.match(segments[0].text, /^好的，这是你需求的最终输出/)
  assert.ok(segments[0].text.includes('```js'))
  assert.ok(segments.some(segment => segment.kind === 'text' && segment.text.includes('正文')))

  const { ctx, calls, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { calls.fetch.push(args); throw new Error('must not fetch') }
  const markupOnly = `<scene_card>${'状'.repeat(100)}</scene_card>短`
  try {
    const automatic = await postprocessor().process({ mode: 'automatic', text: markupOnly, target, signal })
    assert.equal(automatic.text, markupOnly)
    assert.match(automatic.diagnostics[0].message, /可改写的纯正文不足 60 字/)
    await assert.rejects(
      () => postprocessor().process({ mode: 'manual', text: markupOnly, target, nodeId: 'node-1', signal }),
      /可改写的纯正文不足 60 字/,
    )
    assert.equal(calls.fetch.length, 0)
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
  const { ctx, calls, postprocessor } = createContext({
    connectionConfig: { model: 'rewrite4-flash/中温' },
  })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url, init) => {
    urls.push(String(url))
    calls.fetch.push({ url, init })
    if (String(url).endsWith('/models')) {
      return jsonResponse({ object: 'list', data: [{ id: 'rewrite4-flash/中温' }, { id: 'rewrite4-flash/低温' }] })
    }
    return sseText('校验通过')
  }
  try {
    const result = await postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal })
    assert.equal(result.text, '校验通过')
    assert.deepEqual(urls, [
      'https://revnovel.example/core/v1/models',
      'https://revnovel.example/core/v1/chat/completions',
    ])
    assert.equal(JSON.parse(calls.fetch[1].init.body).model, 'rewrite4-flash/中温')
  } finally {
    globalThis.fetch = originalFetch
  }

  const invalid = createContext({ connectionConfig: { model: 'rewrite4-flash/超温' } })
  await activate(invalid.ctx)
  const originalFetchInvalid = globalThis.fetch
  let invalidRequests = 0
  globalThis.fetch = async () => {
    invalidRequests++
    return jsonResponse({ data: [{ id: 'rewrite4-flash/中温' }] })
  }
  try {
    await assert.rejects(
      () => invalid.postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal }),
      /不在 Revnovel 可用列表/,
    )
    assert.equal(invalidRequests, 1)
  } finally {
    globalThis.fetch = originalFetchInvalid
  }

  const unavailable = createContext({ connectionConfig: { model: 'rewrite4-flash/中温' } })
  await activate(unavailable.ctx)
  const originalFetchUnavailable = globalThis.fetch
  let unavailableRequests = 0
  globalThis.fetch = async (url) => {
    unavailableRequests++
    if (String(url).endsWith('/models')) return new Response('not found', { status: 404 })
    return sseText('仍可改写')
  }
  try {
    const result = await unavailable.postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal })
    assert.equal(result.text, '仍可改写')
    assert.equal(unavailableRequests, 2)
  } finally {
    globalThis.fetch = originalFetchUnavailable
  }
})

test('reports staged and streaming progress and logs metadata without content or secrets', async () => {
  const { ctx, calls, postprocessor } = createContext({ config: { chunkChars: 3000, chunkConcurrency: 1 } })
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init })
    const body = JSON.parse(init.body)
    assert.ok(__testing.countChars(body.messages[0].content) <= 3000)
    return sseText(`改${calls.fetch.length}`)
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
    assert.ok(progress.some(value => value.message.includes('已接收') && value.message.startsWith('第 1/3 段')))
    assert.ok(progress.some(value => value.message.startsWith('第 1/3 段完成 · ') && value.current === 1 && value.total === 3))
    assert.ok(progress.some(value => value.message === '第 3/3 段请求中…' && value.current === 3 && value.total === 3))
    assert.ok(progress.some(value => value.message === '正在合并 3 段结果…' && value.current === 3 && value.total === 3))
    const plan = calls.logs.find(entry => entry.fields?.event === 'revnovel.rewrite.chunk_plan')
    assert.equal(plan.fields.data.chunkChars.length, 3)
    assert.equal(plan.fields.data.chunkChars.reduce((total, length) => total + length, 0), 6001)
    assert.ok(plan.fields.data.chunkChars.every(length => length <= 3000))
    assert.equal(calls.logs.filter(entry => entry.fields?.event === 'revnovel.rewrite.chunk_completed').length, 3)
    const serializedLogs = JSON.stringify(calls.logs)
    assert.ok(!serializedLogs.includes('甲甲甲'))
    assert.ok(!serializedLogs.includes('sk-rw-test'))
    assert.ok(!serializedLogs.includes('改1改2'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('accepts line-oriented SSE data without blank event separators', async () => {
  const { ctx, postprocessor } = createContext()
  await activate(ctx)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"逐"}}]}\n',
    'data: {"choices":[{"delta":{"content":"行"}}]}\n',
    'data: [DONE]\n',
  ])
  try {
    const result = await postprocessor().process({ mode: 'manual', text: '甲'.repeat(60), target, nodeId: 'node-1', signal })
    assert.deepEqual(result, { text: '逐行' })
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
