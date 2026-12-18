const SCOPE = { kind: 'global' }
const CONNECTION_ID = 'revnovel'
const DEFAULT_BASE_URL = 'https://revnovel.org/core/v1'
const DEFAULT_MODEL = 'rewrite4-flash/中温'
const MIN_REWRITE_CHARS = 60
const MAX_REWRITE_CHARS = 20_000
const MAX_CHUNK_CHARS = 6_000
const MIN_CHUNK_CHARS = 1_000
const MAX_CHUNK_CONCURRENCY = 3
const MAX_RETRIES = 5
const BOUNDARY_SEARCH_CHARS = 300
const MODEL_CACHE_TTL_MS = 10 * 60_000
const MODEL_ENDPOINT_TIMEOUT_MS = 15_000
const PROTECTED_TAG_NAMES = ['scene_card', 'suot', 'options', 'state', 'status_bar', 'statusbar', 'details']
const LEADING_CHATTER_PATTERNS = [
  /^(?:好的|当然|没问题)[，,]\s*(?:这是|以下(?:是|为))[^\n]{0,40}[:：][ \t]*(?:\r?\n)+/,
  /^(?:以下是|这是)(?:你|您)?(?:需要|要求|要)的[^\n]{0,40}[:：][ \t]*(?:\r?\n)+/,
]

const DEFAULTS = {
  timeoutMs: 300_000,
  idleTimeoutMs: 120_000,
  chunkChars: MAX_CHUNK_CHARS,
  chunkConcurrency: 1,
  retryCount: 2,
  maxChars: 30_000,
  protectMarkup: true,
}

class RevnovelRequestError extends Error {
  constructor(message, { code, status, retryable = false, retryAfterMs, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'RevnovelRequestError'
    this.code = code
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

class RevnovelTimeoutError extends RevnovelRequestError {
  constructor(kind, timeoutMs) {
    super(
      kind === 'total'
        ? `请求总超时（${formatDurationSeconds(timeoutMs)}）`
        : `响应空闲超时（${formatDurationSeconds(timeoutMs)} 无新数据）`,
      { code: 'timeout', retryable: true },
    )
    this.name = 'RevnovelTimeoutError'
    this.timeoutKind = kind
  }
}

export const REWRITE_RPC_NAME = 'revnovel.narrative-rewriter.rewriteNode'

export async function activate(ctx) {
  const logger = ctx.logger.child('rewrite')
  const modelCache = new Map()
  ctx.rpc.register(REWRITE_RPC_NAME, async params => {
    const request = parseRewriteRequest(params)
    return await rewriteNarrativeNode(ctx, logger, modelCache, request)
  })
}

function parseRewriteRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Revnovel rewrite request must include timelineId, branchId, and nodeId')
  }
  const input = value
  const timelineId = typeof input.timelineId === 'string' ? input.timelineId.trim() : ''
  const branchId = typeof input.branchId === 'string' ? input.branchId.trim() : ''
  const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : ''
  if (!timelineId || !branchId || !nodeId) {
    throw new Error('Revnovel rewrite request must include timelineId, branchId, and nodeId')
  }
  return { timelineId, branchId, nodeId }
}

async function rewriteNarrativeNode(ctx, logger, modelCache, request) {
  return await ctx.timeline.run(
    { scope: 'timeline', timelineId: request.timelineId, branchId: request.branchId },
    async execution => {
      const signal = execution.signal ?? ctx.lifecycle?.signal
      const settings = await readSettings(ctx)
      const headSnapshot = await ctx.narrative.read({
        selection: { kind: 'tail', count: 1 },
        maxNodes: 1,
      })
      const headNode = headSnapshot.nodes.at(-1)
      if (!headNode) throw new Error('当前叙事分支为空，无法改写正文')

      const targetSnapshot = await ctx.narrative.read({
        selection: { kind: 'tail', count: 1, throughNodeId: request.nodeId },
        maxNodes: 1,
      })
      const targetNode = targetSnapshot.nodes.find(node => node.id === request.nodeId)
      if (!targetNode) throw new Error('目标叙事节点不存在或不在当前分支')

      const inputChars = countChars(targetNode.content)
      if (inputChars > settings.maxChars) {
        rejectRewrite(`正文超过 ${settings.maxChars} 字符，已拒绝 Revnovel 改写`, 'too_long', logger, inputChars, request.nodeId)
      }
      if (inputChars < MIN_REWRITE_CHARS) {
        rejectRewrite(`正文不足 ${MIN_REWRITE_CHARS} 字，已拒绝 Revnovel 改写`, 'too_short', logger, inputChars, request.nodeId)
      }
      const plan = buildRewritePlan(targetNode.content, settings)
      if (plan.jobs.length === 0) {
        rejectRewrite(
          `可改写的纯正文不足 ${MIN_REWRITE_CHARS} 字，已拒绝 Revnovel 改写`,
          'insufficient_prose',
          logger,
          inputChars,
          request.nodeId,
        )
      }

      try {
        const rewritten = await ctx.connections.use({ connectionId: CONNECTION_ID }, async session => {
          const apiKey = session.credential.apiKey
          if (!apiKey) throw new Error('Revnovel 连接缺少 API Key，请重新配置扩展服务连接。')
          const baseUrl = resolveBaseUrl(connectionText(session.profile.config.baseUrl) ?? DEFAULT_BASE_URL)
          const model = connectionText(session.profile.config.model) ?? ''
          const networkFetch = (url, init) => ctx.network.fetch(url, init)
          if (model) {
            await ensureModelAvailable({
              apiKey,
              baseUrl,
              model,
              fetch: networkFetch,
              userSignal: signal,
              timeoutMs: settings.timeoutMs,
              idleTimeoutMs: settings.idleTimeoutMs,
              modelCache,
              logger,
              mode: 'manual',
            })
          }
          return await rewriteInChunks({
            plan,
            apiKey,
            baseUrl,
            model,
            fetch: networkFetch,
            mode: 'manual',
            timeoutMs: settings.timeoutMs,
            idleTimeoutMs: settings.idleTimeoutMs,
            chunkChars: settings.chunkChars,
            chunkConcurrency: settings.chunkConcurrency,
            retryCount: settings.retryCount,
            protectMarkup: settings.protectMarkup,
            signal,
            logger,
          })
        })
        if (!rewritten.trim()) throw new Error('Revnovel 返回了空正文')
        const edited = await ctx.narrative.editNode({
          nodeId: request.nodeId,
          expectedHeadNodeId: headNode.id,
          expectedRaw: targetNode.content,
          content: rewritten,
        })
        const outputChars = countChars(rewritten)
        logger.log('info', 'Revnovel rewrite completed', {
          event: 'revnovel.rewrite.completed',
          data: { mode: 'manual', nodeId: request.nodeId, inputChars, outputChars },
        })
        return {
          nodeId: request.nodeId,
          headNodeId: edited.headNodeId,
          changesetId: edited.changesetId,
          inputChars,
          outputChars,
        }
      } catch (error) {
        logger.log('error', 'Revnovel rewrite failed', {
          event: 'revnovel.rewrite.failed',
          data: { mode: 'manual', nodeId: request.nodeId, inputChars, error: errorMessage(error) },
        })
        throw error
      }
    },
  )
}

function rejectRewrite(message, reason, logger, inputChars, nodeId) {
  logger.log('warn', 'Revnovel rewrite skipped', {
    event: 'revnovel.rewrite.skipped',
    data: { mode: 'manual', nodeId, inputChars, reason },
  })
  throw new Error(message)
}

async function readSettings(ctx) {
  const values = {}
  for (const key of Object.keys(DEFAULTS)) {
    const entry = await ctx.storage.configs.get({ scope: SCOPE, key })
    values[key] = entry?.value ?? DEFAULTS[key]
  }
  const timeoutMs = clampNumber(values.timeoutMs, DEFAULTS.timeoutMs, 30_000, 600_000, true)
  return {
    timeoutMs,
    idleTimeoutMs: clampNumber(values.idleTimeoutMs, DEFAULTS.idleTimeoutMs, 15_000, 300_000, true),
    chunkChars: clampNumber(values.chunkChars, DEFAULTS.chunkChars, MIN_CHUNK_CHARS, MAX_REWRITE_CHARS, true),
    chunkConcurrency: clampNumber(values.chunkConcurrency, DEFAULTS.chunkConcurrency, 1, MAX_CHUNK_CONCURRENCY, true),
    retryCount: clampNumber(values.retryCount, DEFAULTS.retryCount, 0, MAX_RETRIES, true),
    maxChars: clampNumber(values.maxChars, DEFAULTS.maxChars, 1_000, 200_000, true),
    protectMarkup: values.protectMarkup !== false,
  }
}

function clampNumber(value, fallback, min, max, integer) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const normalized = integer ? Math.round(value) : value
  return Math.min(max, Math.max(min, normalized))
}

function connectionText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function countChars(value) {
  if (typeof value !== 'string') return 0
  let count = 0
  for (const _ of value) count++
  return count
}

function resolveBaseUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!value) throw new Error('Revnovel Base URL 不能为空')
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`Revnovel Base URL 无效：${value}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Revnovel Base URL 必须使用 http 或 https 协议')
  }
  if (parsed.username || parsed.password) throw new Error('Revnovel Base URL 不能包含用户名或密码')
  if (parsed.search || parsed.hash) throw new Error('Revnovel Base URL 不能包含查询参数或片段')
  const hostname = parsed.hostname.toLowerCase()
  if (hostname === 'revnovel.org' || hostname.endsWith('.revnovel.org')) {
    const path = parsed.pathname.replace(/\/+$/, '') || '/'
    if (path === '/v1' || path.startsWith('/v1/')) {
      throw new Error('Revnovel 扩展只支持 Core 原文改写接口 /core/v1；/v1 是聊天代理接口，不适用于本扩展。')
    }
    if (path === '/rw/v1' || path.startsWith('/rw/v1/')) {
      throw new Error('Revnovel 扩展不能直接使用裸模型端点 /rw/v1，请改用 /core/v1。')
    }
    if (path !== '/core/v1' && path !== '/core/v1/chat/completions') {
      throw new Error('Revnovel 扩展需要 /core/v1 端点；请将 Base URL 设为 https://revnovel.org/core/v1。')
    }
  }
  return value
}

function chatCompletionsUrl(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
}

function modelsUrl(baseUrl) {
  let trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) trimmed = trimmed.slice(0, -'/chat/completions'.length)
  return trimmed.endsWith('/models') ? trimmed : `${trimmed}/models`
}

async function ensureModelAvailable(input) {
  const key = `${input.baseUrl}\n${input.apiKey}`
  const now = Date.now()
  const cached = input.modelCache?.get(key)
  if (cached && cached.expiresAt > now) {
    if (cached.ids === null || modelMatches(input.model, cached.ids)) return
    throw unavailableModelError(input.model, cached.ids)
  }

  let ids
  try {
    ids = await fetchModelIds(input)
  } catch (error) {
    if (input.userSignal?.aborted) throw error
    if (error instanceof RevnovelRequestError && (error.status === 401 || error.status === 403)) throw error
    input.logger.log('warn', 'Revnovel model list unavailable', {
      event: 'revnovel.rewrite.model_list_unavailable',
      data: { mode: input.mode, error: errorMessage(error) },
    })
    return
  }
  if (!ids.length) {
    input.modelCache?.set(key, { ids: null, expiresAt: now + 60_000 })
    return
  }
  input.modelCache?.set(key, { ids, expiresAt: now + MODEL_CACHE_TTL_MS })
  if (!modelMatches(input.model, ids)) throw unavailableModelError(input.model, ids)
}

function modelMatches(model, ids) {
  if (ids.includes(model)) return true
  const base = model.split('/')[0]
  return ids.includes(base)
}

function unavailableModelError(model, ids) {
  return new RevnovelRequestError(
    `当前模型“${model}”不在 Revnovel 可用列表中；可用模型：${ids.join('、')}`,
    { code: 'model_unavailable' },
  )
}

async function fetchModelIds(input) {
  const deadline = createRequestDeadline({
    signal: input.userSignal,
    timeoutMs: Math.min(input.timeoutMs ?? MODEL_ENDPOINT_TIMEOUT_MS, MODEL_ENDPOINT_TIMEOUT_MS),
    idleTimeoutMs: Math.min(input.idleTimeoutMs ?? MODEL_ENDPOINT_TIMEOUT_MS, MODEL_ENDPOINT_TIMEOUT_MS),
  })
  try {
    const response = await input.fetch(modelsUrl(input.baseUrl), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
      },
      redirect: 'error',
      signal: deadline.signal,
    })
    deadline.resetIdle()
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw await httpResponseError(response)
      return []
    }
    let payload
    try {
      payload = await response.json()
    } catch {
      return []
    }
    return extractModelIds(payload)
  } catch (error) {
    if (input.userSignal?.aborted) throw abortError(input.userSignal)
    const timedOut = deadline.timedOut()
    if (timedOut) throw new RevnovelTimeoutError(timedOut.kind, timedOut.ms)
    throw error
  } finally {
    deadline.dispose()
  }
}

function extractModelIds(payload) {
  const ids = new Set()
  const add = value => {
    if (typeof value === 'string') {
      if (value.trim()) ids.add(value.trim())
      return
    }
    if (!value || typeof value !== 'object') return
    for (const key of ['id', 'name', 'model']) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        ids.add(value[key].trim())
        return
      }
    }
  }
  const visit = value => {
    if (Array.isArray(value)) {
      for (const item of value) add(item)
      return
    }
    if (!value || typeof value !== 'object') return
    if (typeof value.id === 'string' || typeof value.name === 'string' || typeof value.model === 'string') {
      add(value)
      return
    }
    for (const key of ['data', 'models', 'rewrite_models', 'result', 'items']) {
      if (Object.hasOwn(value, key)) visit(value[key])
    }
  }
  visit(payload)
  return [...ids]
}

function normalizeChunkChars(value) {
  if (!Number.isInteger(value) || value < 1) throw new TypeError('maxChars must be a positive integer')
  return value
}

function splitRewriteText(text, maxChars = MAX_CHUNK_CHARS) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  maxChars = normalizeChunkChars(maxChars)
  const points = Array.from(text)
  if (points.length <= maxChars) return [{ text, separatorAfter: '' }]

  const chunkCount = Math.ceil(points.length / maxChars)
  const chunks = []
  let start = 0
  for (let index = 1; index < chunkCount; index++) {
    const remaining = chunkCount - index
    const ideal = Math.round((points.length * index) / chunkCount)
    const min = Math.max(start + 1, points.length - remaining * maxChars)
    const max = Math.min(start + maxChars, points.length - remaining)
    const split = findSplitIndex(points, ideal, min, max)
    let leftEnd = split
    while (leftEnd > start && isWhitespacePoint(points[leftEnd - 1])) leftEnd--
    let rightStart = split
    while (rightStart < points.length && isWhitespacePoint(points[rightStart])) rightStart++
    if (leftEnd <= start) {
      leftEnd = split
      rightStart = split
    }
    const chunkText = points.slice(start, leftEnd).join('')
    if (!chunkText.trim()) throw new Error('正文分段后出现空段')
    chunks.push({ text: chunkText, separatorAfter: points.slice(leftEnd, rightStart).join('') })
    start = rightStart
  }
  const tail = points.slice(start).join('')
  if (!tail.trim()) throw new Error('正文分段后出现空段')
  chunks.push({ text: tail, separatorAfter: '' })
  return chunks
}

function findSplitIndex(points, ideal, min, max) {
  const searchStart = Math.max(min, ideal - BOUNDARY_SEARCH_CHARS)
  const searchEnd = Math.min(max, ideal + BOUNDARY_SEARCH_CHARS)
  let bestIndex
  let bestPriority = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let index = searchStart; index <= searchEnd; index++) {
    const priority = boundaryPriority(points, index)
    if (priority === 0) continue
    const distance = Math.abs(index - ideal)
    if (priority > bestPriority || (priority === bestPriority && distance < bestDistance)) {
      bestIndex = index
      bestPriority = priority
      bestDistance = distance
    }
  }
  return bestIndex ?? Math.min(max, Math.max(min, ideal))
}

function boundaryPriority(points, index) {
  const paragraphTail = points.slice(Math.max(0, index - 4), index).join('')
  if (/\r?\n\r?\n$/.test(paragraphTail)) return 4
  if (points[index - 1] === '\n' || points[index - 1] === '\r') return 3
  const sentenceTail = points.slice(Math.max(0, index - 2), index).join('')
  if (/[。！？!?；;…][”’」』）】]?$/.test(sentenceTail)) return 2
  if (/[，,、：:]$/.test(sentenceTail)) return 1
  if (isWhitespacePoint(points[index - 1]) || isWhitespacePoint(points[index])) return 1
  return 0
}

function isWhitespacePoint(value) {
  return typeof value === 'string' && value.length > 0 && /\s/.test(value)
}

function peelWhitespace(value) {
  let start = 0
  let end = value.length
  while (start < end && /\s/.test(value[start])) start++
  while (end > start && /\s/.test(value[end - 1])) end--
  return { leading: value.slice(0, start), core: value.slice(start, end), trailing: value.slice(end) }
}

function buildRewritePlan(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  const chunkChars = options.chunkChars ?? DEFAULTS.chunkChars
  const protectMarkup = options.protectMarkup !== false
  const rawSegments = protectMarkup ? splitProtectedSegments(text) : (text ? [{ kind: 'text', text }] : [])
  const segments = rawSegments.map(segment => {
    if (segment.kind !== 'text') return { ...segment, chunks: [], jobIndices: [] }
    const { leading, core, trailing } = peelWhitespace(segment.text)
    if (countChars(core) < MIN_REWRITE_CHARS) {
      return { ...segment, leading, core, trailing, chunks: [], jobIndices: [] }
    }
    return {
      ...segment,
      leading,
      core,
      trailing,
      chunks: splitRewriteText(core, chunkChars),
      jobIndices: [],
    }
  })
  const jobs = []
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex]
    for (let chunkIndex = 0; chunkIndex < segment.chunks.length; chunkIndex++) {
      const jobIndex = jobs.length
      segment.jobIndices.push(jobIndex)
      const chunkText = segment.chunks[chunkIndex].text
      jobs.push({ segmentIndex, chunkIndex, text: chunkText, inputChars: countChars(chunkText) })
    }
  }
  return { inputChars: countChars(text), segments, jobs, chunkChars, protectMarkup }
}

function splitProtectedSegments(text) {
  if (typeof text !== 'string') return []
  if (!text) return []
  const spans = []
  collectCodeFenceSpans(text, spans)
  collectRegexSpans(text, /<!--[\s\S]*?-->/g, spans)
  collectProtectedTagSpans(text, spans)
  collectLeadingChatterSpan(text, spans)
  const merged = mergeProtectedSpans(spans, text.length)
  if (!merged.length) return [{ kind: 'text', text }]
  const segments = []
  let cursor = 0
  for (const span of merged) {
    if (span.start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, span.start) })
    segments.push({ kind: 'protected', text: text.slice(span.start, span.end) })
    cursor = span.end
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) })
  return segments
}

function collectCodeFenceSpans(text, spans) {
  const lines = text.split('\n')
  let offset = 0
  let open
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    const lineLength = raw.length + (index < lines.length - 1 ? 1 : 0)
    const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!open) {
      const opening = /^[ \t]*(`{3,}|~{3,})/.exec(clean)
      if (opening) open = { start: offset, marker: opening[1][0], length: opening[1].length }
    } else {
      const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(clean)
      if (closing && closing[1][0] === open.marker && closing[1].length >= open.length) {
        spans.push({ start: open.start, end: offset + raw.length })
        open = undefined
      }
    }
    offset += lineLength
  }
  if (open) spans.push({ start: open.start, end: text.length })
}

function collectRegexSpans(text, regex, spans) {
  regex.lastIndex = 0
  for (const match of text.matchAll(regex)) {
    spans.push({ start: match.index, end: match.index + match[0].length })
  }
}

function collectProtectedTagSpans(text, spans) {
  for (const tag of PROTECTED_TAG_NAMES) {
    const escaped = escapeRegExp(tag)
    const open = new RegExp(`<${escaped}\\b[^>]*>`, 'gi')
    for (const match of text.matchAll(open)) {
      const start = match.index
      if (spans.some(span => start >= span.start && start < span.end)) continue
      const close = new RegExp(`<\\/${escaped}\\s*>`, 'gi')
      close.lastIndex = start + match[0].length
      const closeMatch = close.exec(text)
      const end = closeMatch ? closeMatch.index + closeMatch[0].length : text.length
      spans.push({ start, end })
    }
  }
}

function collectLeadingChatterSpan(text, spans) {
  for (const pattern of LEADING_CHATTER_PATTERNS) {
    const match = pattern.exec(text)
    if (match && match[0].length > 0) {
      spans.push({ start: 0, end: match[0].length })
      return
    }
  }
}

function mergeProtectedSpans(spans, maxLength) {
  const ordered = spans
    .filter(span => span.start >= 0 && span.end > span.start && span.start < maxLength && span.end <= maxLength)
    .sort((left, right) => left.start - right.start || right.end - left.end)
  const merged = []
  for (const span of ordered) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  return merged
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function rewriteInChunks(input) {
  const plan = input.plan ?? buildRewritePlan(input.text, input)
  return await executeRewritePlan(plan, input)
}

async function executeRewritePlan(plan, input) {
  if (!plan.jobs.length) throw new Error(`可改写的正文不足 ${MIN_REWRITE_CHARS} 字`)
  safeReport(input, { message: '正在准备正文…' })
  input.logger.log('info', 'Revnovel rewrite chunk plan prepared', {
    event: 'revnovel.rewrite.chunk_plan',
    data: {
      mode: input.mode,
      inputChars: plan.inputChars,
      chunkCount: plan.jobs.length,
      chunkChars: plan.jobs.map(job => job.inputChars),
      segmentCount: plan.segments.length,
      protectedSegmentCount: plan.segments.filter(segment => segment.kind === 'protected').length,
    },
  })

  const total = plan.jobs.length
  const results = new Array(total)
  const concurrency = clampNumber(input.chunkConcurrency, DEFAULTS.chunkConcurrency, 1, MAX_CHUNK_CONCURRENCY, true)
  const runController = new AbortController()
  const runSignal = input.signal ? AbortSignal.any([input.signal, runController.signal]) : runController.signal
  let nextIndex = 0

  const worker = async () => {
    for (;;) {
      if (input.signal?.aborted) throw abortError(input.signal)
      if (runSignal.aborted) throw runSignal.reason instanceof Error ? runSignal.reason : abortError(runSignal)
      const jobIndex = nextIndex++
      if (jobIndex >= total) return
      const job = plan.jobs[jobIndex]
      const chunkNumber = jobIndex + 1
      const segmentLabel = total === 1 ? '正文' : `第 ${chunkNumber}/${total} 段`
      safeReport(input, { message: `${segmentLabel}请求中…`, current: chunkNumber, total })
      input.logger.log('info', 'Revnovel chunk request started', {
        event: 'revnovel.rewrite.chunk_started',
        data: { mode: input.mode, chunkIndex: chunkNumber, chunkCount: total, inputChars: job.inputChars },
      })
      const startedAt = Date.now()
      try {
        const outcome = await rewriteChunkWithRetry({
          ...input,
          text: job.text,
          signal: runSignal,
          userSignal: input.signal,
          chunkNumber,
          total,
          segmentLabel,
        })
        results[jobIndex] = outcome.text
        const durationMs = Date.now() - startedAt
        input.logger.log('info', 'Revnovel chunk request completed', {
          event: 'revnovel.rewrite.chunk_completed',
          data: {
            mode: input.mode,
            chunkIndex: chunkNumber,
            chunkCount: total,
            inputChars: job.inputChars,
            outputChars: countChars(outcome.text),
            durationMs,
            attempts: outcome.attempts,
            firstDeltaMs: outcome.firstDeltaMs,
          },
        })
        safeReport(input, {
          message: `${segmentLabel}完成 · ${formatDurationSeconds(durationMs)}`,
          current: chunkNumber,
          total,
        })
      } catch (error) {
        runController.abort(error)
        if (total === 1) throw error
        throw new Error(`第 ${chunkNumber}/${total} 段改写失败：${errorMessage(error)}`, { cause: error })
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()))
  if (total > 1) {
    safeReport(input, { message: `正在合并 ${total} 段结果…`, current: total, total })
    input.logger.log('info', 'Revnovel merging rewritten chunks', {
      event: 'revnovel.rewrite.merging',
      data: { mode: input.mode, chunkCount: total },
    })
  }
  return composeRewrittenPlan(plan, results)
}

function composeRewrittenPlan(plan, rewrittenResults) {
  let output = ''
  for (const segment of plan.segments) {
    if (segment.kind !== 'text' || segment.chunks.length === 0) {
      output += segment.text
      continue
    }
    const rewrittenChunks = segment.jobIndices.map(index => rewrittenResults[index])
    output += segment.leading
    output += joinRewrittenChunks(segment.chunks, rewrittenChunks)
    output += segment.trailing
  }
  return output
}

async function rewriteChunkWithRetry(input) {
  const maxAttempts = Math.max(0, Number.isInteger(input.retryCount) ? input.retryCount : 0) + 1
  const chunkStartedAt = Date.now()
  let attempt = 0
  for (;;) {
    attempt++
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : abortError(input.signal)
    const progress = createStreamProgressReporter(input, chunkStartedAt)
    let firstDeltaMs
    try {
      const text = await rewriteText({
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        model: input.model,
        text: input.text,
        fetch: input.fetch,
        timeoutMs: input.timeoutMs,
        idleTimeoutMs: input.idleTimeoutMs,
        signal: input.signal,
        userSignal: input.userSignal,
        onStreamDelta: delta => {
          if (firstDeltaMs === undefined) firstDeltaMs = Date.now() - chunkStartedAt
          progress(delta)
        },
      })
      if (!text.trim()) throw new Error('Revnovel 返回了空正文')
      return { text, attempts: attempt, firstDeltaMs, durationMs: Date.now() - chunkStartedAt }
    } catch (error) {
      if (input.userSignal?.aborted || input.signal?.aborted) throw error
      if (!isRetryableError(error) || attempt >= maxAttempts) throw error
      const backoffMs = error.retryAfterMs ?? Math.min(6_000, 750 * 2 ** (attempt - 1))
      input.logger.log('warn', 'Revnovel chunk request retrying', {
        event: 'revnovel.rewrite.chunk_retry',
        data: {
          mode: input.mode,
          chunkIndex: input.chunkNumber,
          chunkCount: input.total,
          attempt,
          nextAttempt: attempt + 1,
          maxAttempts,
          delayMs: backoffMs,
          error: errorMessage(error),
        },
      })
      safeReport(input, {
        message: `${input.segmentLabel}重试中（${attempt + 1}/${maxAttempts}）…`,
        current: input.chunkNumber,
        total: input.total,
      })
      if (input.sleep) await input.sleep(backoffMs)
      else await sleep(backoffMs, input.signal)
    }
  }
}

function createStreamProgressReporter(input, chunkStartedAt) {
  let lastReportAt = 0
  return delta => {
    const now = Date.now()
    if (now - lastReportAt < 750) return
    lastReportAt = now
    let detail
    if (delta.contentChars > 0) detail = `已接收 ${delta.contentChars} 字`
    else if (delta.reasoningChars > 0) detail = `模型思考中（${delta.reasoningChars} 字）`
    else detail = '已连接'
    safeReport(input, {
      message: `${input.segmentLabel}${detail} · ${formatDurationSeconds(now - chunkStartedAt)}`,
      current: input.chunkNumber,
      total: input.total,
    })
  }
}

function safeReport(input, progress) {
  try {
    input.reportProgress?.(progress)
  } catch {
    // Progress reporting is best-effort and must never fail a rewrite.
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : abortError(signal))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : abortError(signal))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function createRequestDeadline(input) {
  const timeoutMs = Math.max(1, Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULTS.timeoutMs)
  const idleTimeoutMs = Math.max(1, Number.isFinite(input.idleTimeoutMs) ? input.idleTimeoutMs : DEFAULTS.idleTimeoutMs)
  const totalController = new AbortController()
  const idleController = new AbortController()
  let totalTriggered = false
  let idleTriggered = false
  let idleTimer

  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }
  const armIdle = () => {
    clearIdle()
    idleTimer = setTimeout(() => {
      idleTriggered = true
      idleController.abort()
    }, idleTimeoutMs)
  }
  const totalTimer = setTimeout(() => {
    totalTriggered = true
    totalController.abort()
  }, timeoutMs)
  armIdle()

  const signals = []
  if (input.signal) signals.push(input.signal)
  signals.push(totalController.signal, idleController.signal)
  return {
    signal: AbortSignal.any(signals),
    resetIdle: armIdle,
    timedOut: () => {
      if (totalTriggered) return { kind: 'total', ms: timeoutMs }
      if (idleTriggered) return { kind: 'idle', ms: idleTimeoutMs }
      return undefined
    },
    dispose: () => {
      clearTimeout(totalTimer)
      clearIdle()
    },
  }
}

async function rewriteText(input) {
  const url = chatCompletionsUrl(input.baseUrl)
  const body = {
    messages: [{ role: 'user', content: input.text }],
    stream: true,
    ...(input.model ? { model: input.model } : {}),
  }
  const deadline = createRequestDeadline({
    signal: input.userSignal ?? input.signal,
    timeoutMs: input.timeoutMs,
    idleTimeoutMs: input.idleTimeoutMs,
  })
  try {
    const response = await input.fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream, application/json',
        Authorization: `Bearer ${input.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: deadline.signal,
    })
    deadline.resetIdle()
    if (!response.ok) throw await httpResponseError(response)

    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (contentType.includes('text/event-stream')) {
      return await readSseText(response, deadline.signal, {
        onData: () => deadline.resetIdle(),
        onDelta: delta => input.onStreamDelta?.(delta),
      })
    }
    if (contentType.includes('application/json')) {
      let data
      try {
        data = await response.json()
      } catch {
        throw new RevnovelRequestError('Revnovel 返回了无法解析的 JSON', { code: 'invalid_json' })
      }
      const apiError = extractApiError(data)
      if (apiError) throw streamPayloadError(apiError)
      const text = extractResponseText(data)
      if (text !== undefined) return text
      throw new Error('Revnovel 返回 JSON 中没有可识别的正文')
    }
    return await response.text()
  } catch (error) {
    if (input.userSignal?.aborted) throw abortError(input.userSignal)
    const timedOut = deadline.timedOut()
    if (timedOut) throw new RevnovelTimeoutError(timedOut.kind, timedOut.ms)
    throw error
  } finally {
    deadline.dispose()
  }
}

async function readSseText(response, signal, options = {}) {
  if (!response.body) throw new Error('Revnovel 响应没有可读取的流')
  const reader = response.body.getReader()
  const decoder = new globalThis.TextDecoder()
  let lineBuffer = ''
  let eventType = ''
  let dataLines = []
  let result = ''
  let contentChars = 0
  let reasoningChars = 0
  let streamClosed = false

  const dispatch = () => {
    if (!dataLines.length) {
      eventType = ''
      return false
    }
    const raw = dataLines.join('\n')
    const type = eventType
    eventType = ''
    dataLines = []
    const decoded = decodeSseData(raw, type)
    if (decoded.done) return true
    if (decoded.text) {
      result += decoded.text
      contentChars += countChars(decoded.text)
      options.onDelta?.({ content: decoded.text, contentChars, reasoningChars })
    }
    if (decoded.reasoning) {
      reasoningChars += countChars(decoded.reasoning)
      options.onDelta?.({ reasoning: decoded.reasoning, contentChars, reasoningChars })
    }
    return false
  }

  const pushLine = line => {
    if (line === '') return dispatch()
    if (line.startsWith(':')) return false
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventType = value
    else if (field === 'data') {
      dataLines.push(value)
      if (isCompleteSseData(dataLines.join('\n'))) return dispatch()
    }
    return false
  }

  const consumeLines = final => {
    let start = 0
    for (let index = 0; index < lineBuffer.length; index++) {
      const char = lineBuffer[index]
      if (char !== '\n' && char !== '\r') continue
      const line = lineBuffer.slice(start, index)
      if (char === '\r' && lineBuffer[index + 1] === '\n') index++
      start = index + 1
      if (pushLine(line)) return true
    }
    lineBuffer = lineBuffer.slice(start)
    if (final && lineBuffer.length > 0) {
      const line = lineBuffer
      lineBuffer = ''
      if (pushLine(line)) return true
    }
    return false
  }

  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done: streamDone } = await readWithSignal(reader, signal)
      if (streamDone) {
        streamClosed = true
        break
      }
      options.onData?.()
      lineBuffer += decoder.decode(value, { stream: true })
      if (consumeLines(false)) return result
    }
    lineBuffer += decoder.decode()
    if (consumeLines(true)) return result
    if (dispatch()) return result
    return result
  } finally {
    if (!streamClosed) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function readWithSignal(reader, signal) {
  if (!signal) return reader.read()
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isCompleteSseData(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed === '[DONE]') return true
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

function decodeSseData(raw, eventType) {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  if (trimmed === '[DONE]') return { done: true }
  let data
  try {
    data = JSON.parse(trimmed)
  } catch {
    if (eventType === 'error') {
      throw new RevnovelRequestError(`Revnovel 流式错误：${trimmed.slice(0, 500)}`, { code: 'stream_error' })
    }
    return {}
  }
  if (eventType === 'error') {
    const apiError = extractApiError(data) ?? {
      message: typeof data === 'string' ? data : trimmed.slice(0, 500),
      code: 'stream_error',
    }
    throw streamPayloadError(apiError)
  }
  const apiError = extractApiError(data)
  if (apiError) throw streamPayloadError(apiError)
  return extractResponseDelta(data)
}

function parseSseLine(line) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':') || trimmed.startsWith('event:') || trimmed.startsWith('id:') || trimmed.startsWith('retry:')) return {}
  const raw = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
  if (!raw) return {}
  if (raw === '[DONE]') return { done: true }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return {}
  }
  const apiError = extractApiError(data)
  if (apiError) return { error: apiError.message, ...(apiError.code ? { code: apiError.code } : {}) }
  const delta = extractResponseDelta(data)
  return {
    ...(delta.text !== undefined ? { text: delta.text } : {}),
    ...(delta.reasoning !== undefined ? { reasoning: delta.reasoning } : {}),
  }
}

function extractApiError(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  const candidates = []
  if (payload.error !== undefined && payload.error !== null) candidates.push(payload.error)
  if ((payload.type === 'error' || (typeof payload.code === 'string' && typeof payload.message === 'string')) && !payload.choices) {
    candidates.push(payload)
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      return { message: candidate, code: typeof payload.code === 'string' ? payload.code : undefined }
    }
    if (!candidate || typeof candidate !== 'object') continue
    const message = typeof candidate.message === 'string'
      ? candidate.message
      : typeof payload.message === 'string'
        ? payload.message
        : typeof candidate.detail === 'string'
          ? candidate.detail
          : typeof payload.detail === 'string'
            ? payload.detail
            : typeof candidate.code === 'string'
              ? candidate.code
              : ''
    const code = typeof candidate.code === 'string'
      ? candidate.code
      : typeof payload.code === 'string'
        ? payload.code
        : undefined
    const type = typeof candidate.type === 'string'
      ? candidate.type
      : typeof payload.type === 'string'
        ? payload.type
        : undefined
    if (message || code) return { message: message || '未知错误', code, type }
  }
  return undefined
}

function streamPayloadError(payload) {
  const code = payload.code
  return new RevnovelRequestError(
    `Revnovel 流式错误${code ? ` [${code}]` : ''}: ${payload.message || '上游返回错误'}`,
    {
      code: code ?? 'stream_error',
      retryable: isRetryableStreamError(payload),
    },
  )
}

function isRetryableStreamError(payload) {
  if (payload.type === 'server_error') return true
  return new Set(['rate_limit_exceeded', 'overloaded', 'server_error', 'upstream_error', 'timeout']).has(payload.code)
}

function extractResponseText(data) {
  return extractResponseDelta(data).text
}

function extractResponseDelta(data) {
  if (typeof data === 'string') return { text: data }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
  const delta = choice && typeof choice === 'object' ? choice.delta : undefined
  const message = choice && typeof choice === 'object' ? choice.message : undefined
  let text
  let reasoning

  if (delta && typeof delta === 'object') {
    if (typeof delta.content === 'string') text = delta.content
    if (typeof delta.reasoning_content === 'string') reasoning = delta.reasoning_content
    else if (typeof delta.reasoning === 'string') reasoning = delta.reasoning
  } else if (typeof data.delta === 'string') {
    text = data.delta
  } else if (data.delta && typeof data.delta === 'object') {
    if (typeof data.delta.content === 'string') text = data.delta.content
    if (typeof data.delta.reasoning_content === 'string') reasoning = data.delta.reasoning_content
  }
  if (text === undefined && choice && typeof choice.text === 'string') text = choice.text
  if (message && typeof message === 'object') {
    if (text === undefined && typeof message.content === 'string') text = message.content
    if (reasoning === undefined && typeof message.reasoning_content === 'string') reasoning = message.reasoning_content
  }
  if (text === undefined && typeof data.text === 'string') text = data.text
  if (text === undefined && typeof data.content === 'string') text = data.content
  if (reasoning === undefined && typeof data.reasoning_content === 'string') reasoning = data.reasoning_content
  return {
    ...(text !== undefined ? { text } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  }
}

async function httpResponseError(response) {
  const status = response.status
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
  let detail = ''
  let code
  try {
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    const text = (await response.text()).slice(0, 1_000)
    if (text) {
      if (contentType.includes('application/json')) {
        try {
          const data = JSON.parse(text)
          const apiError = extractApiError(data)
          if (apiError) {
            detail = apiError.message
            code = apiError.code ?? apiError.type
          } else if (data && typeof data === 'object' && typeof data.message === 'string') {
            detail = data.message
          } else if (data && typeof data === 'object' && typeof data.detail === 'string') {
            detail = data.detail
          } else {
            detail = text
          }
        } catch {
          detail = text
        }
      } else {
        detail = text
      }
    }
  } catch {
    // Ignore unreadable error bodies; the HTTP status is still actionable.
  }

  let headline = `HTTP ${status}`
  if (detail) headline += `: ${detail}`
  else if (code) headline += `: ${code}`
  if (detail && code && !detail.includes(code)) headline += ` [${code}]`

  let hint = ''
  if (status === 401) {
    hint = 'Revnovel API Key 无效或未配置，请检查扩展服务连接'
  } else if (status === 403 && isConsentError(code, detail)) {
    hint = '请先在 https://revnovel.org/keys 阅读并同意隐私披露声明'
  } else if (status === 400 && code === 'stream_required') {
    hint = 'Revnovel 要求流式请求（stream: true）'
  }
  return new RevnovelRequestError(
    hint ? `${headline}（${hint}）` : headline,
    {
      code: code ?? `http_${status}`,
      status,
      retryable: isRetryableStatus(status),
      retryAfterMs,
    },
  )
}

function isConsentError(code, detail) {
  return code === 'consent_required'
    || code === 'human_consent_required'
    || /consent|隐私披露|隐私声明/i.test(`${code ?? ''} ${detail}`)
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)
}

function parseRetryAfter(value) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1_000)
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.min(30_000, Math.max(0, date - Date.now()))
  return undefined
}

function isRetryableError(error) {
  if (!error) return false
  if (typeof error.retryable === 'boolean') return error.retryable
  if (typeof error.status === 'number') return isRetryableStatus(error.status)
  if (error.name === 'AbortError') return false
  const message = error.message ?? String(error)
  return /fetch failed|network|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket|terminated|other side closed|undici/i.test(message)
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException('Revnovel 改写已取消', 'AbortError')
}

function joinRewrittenChunks(chunks, rewritten) {
  if (chunks.length !== rewritten.length) throw new Error('Revnovel 返回的分段数量不一致')
  let result = ''
  for (let index = 0; index < chunks.length; index++) {
    const text = rewritten[index].trim()
    if (!text) {
      throw new Error(chunks.length === 1
        ? 'Revnovel 返回了空正文'
        : `Revnovel 第 ${index + 1}/${chunks.length} 段返回了空正文`)
    }
    result += text
    result += chunks[index].separatorAfter
  }
  return result
}

function formatDurationSeconds(durationMs) {
  const seconds = Math.max(1, Math.round(durationMs / 1_000))
  return seconds >= 60
    ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
    : `${seconds} 秒`
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export const __testing = {
  REWRITE_RPC_NAME,
  MAX_CHUNK_CHARS,
  MIN_REWRITE_CHARS,
  MAX_REWRITE_CHARS,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  buildRewritePlan,
  chatCompletionsUrl,
  countChars,
  createRequestDeadline,
  ensureModelAvailable,
  extractApiError,
  extractModelIds,
  extractResponseDelta,
  extractResponseText,
  joinRewrittenChunks,
  modelsUrl,
  parseSseLine,
  readSseText,
  resolveBaseUrl,
  rewriteInChunks,
  rewriteText,
  splitProtectedSegments,
  splitRewriteText,
}
