const SCOPE = { kind: 'global' }
const CONNECTION_ID = 'revnovel'
const DEFAULT_BASE_URL = 'https://revnovel.org/core/v1'
const MAX_CHUNK_CHARS = 3000
const BOUNDARY_SEARCH_CHARS = 300
const DEFAULTS = {
  autoApply: false,
  timeoutMs: 180_000,
  maxChars: 30_000,
}

export async function activate(ctx) {
  const logger = ctx.logger.child('rewrite')
  ctx.narrative.registerPostprocessor({
    id: 'revnovel.narrative-rewriter/rewrite',
    label: '修改正文',
    description: '单独使用工具处理当前叙事正文',
    orderIndex: 100,
    async process(input) {
      const settings = await readSettings(ctx)
      if (input.mode === 'automatic' && !settings.autoApply) return undefined
      if (input.text.length > settings.maxChars) {
        const message = `正文超过 ${settings.maxChars} 字符，已跳过 Revnovel 改写`
        logger.log('warn', 'Revnovel rewrite skipped: text exceeds configured limit', {
          event: 'revnovel.rewrite.skipped',
          data: { mode: input.mode, inputChars: input.text.length, maxChars: settings.maxChars },
        })
        if (input.mode === 'automatic') return { text: input.text, diagnostics: [{ message }] }
        throw new Error(message)
      }

      try {
        const rewritten = await ctx.connections.use({ connectionId: CONNECTION_ID }, async session => {
          const apiKey = session.credential.apiKey
          if (!apiKey) throw new Error('Revnovel 连接缺少 API Key，请重新配置扩展服务连接。')
          const baseUrl = connectionText(session.profile.config.baseUrl) ?? DEFAULT_BASE_URL
          const model = connectionText(session.profile.config.model) ?? ''
          return await rewriteInChunks({
            apiKey,
            baseUrl,
            model,
            fetch: (url, init) => ctx.network.fetch(url, init),
            mode: input.mode,
            text: input.text,
            timeoutMs: settings.timeoutMs,
            signal: input.signal,
            logger,
            reportProgress: input.reportProgress,
          })
        })
        if (!rewritten.trim()) throw new Error('Revnovel 返回了空正文')
        logger.log('info', 'Revnovel rewrite completed', {
          event: 'revnovel.rewrite.completed',
          data: { mode: input.mode, inputChars: input.text.length, outputChars: rewritten.length },
        })
        return { text: rewritten }
      } catch (error) {
        logger.log('error', 'Revnovel rewrite failed', {
          event: 'revnovel.rewrite.failed',
          data: { mode: input.mode, inputChars: input.text.length, error: errorMessage(error) },
        })
        if (input.signal.aborted || input.mode === 'manual') throw error
        return { text: input.text, diagnostics: [{ message: `Revnovel 改写失败，已保留原文：${errorMessage(error)}` }] }
      }
    },
  })
}

async function readSettings(ctx) {
  const values = {}
  for (const key of Object.keys(DEFAULTS)) {
    const entry = await ctx.storage.configs.get({ scope: SCOPE, key })
    values[key] = entry?.value ?? DEFAULTS[key]
  }
  return {
    autoApply: values.autoApply === true,
    timeoutMs: typeof values.timeoutMs === 'number' && Number.isFinite(values.timeoutMs)
      ? Math.min(300_000, Math.max(30_000, values.timeoutMs)) : DEFAULTS.timeoutMs,
    maxChars: typeof values.maxChars === 'number' && Number.isFinite(values.maxChars)
      ? Math.min(200_000, Math.max(1_000, values.maxChars)) : DEFAULTS.maxChars,
  }
}

function connectionText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

async function rewriteInChunks(input) {
  input.reportProgress?.({ message: '正在准备正文…' })
  const chunks = splitRewriteText(input.text)
  input.logger.log('info', 'Revnovel rewrite chunk plan prepared', {
    event: 'revnovel.rewrite.chunk_plan',
    data: {
      mode: input.mode,
      inputChars: input.text.length,
      chunkCount: chunks.length,
      chunkChars: chunks.map(chunk => chunk.text.length),
    },
  })
  const rewritten = []
  for (let index = 0; index < chunks.length; index++) {
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error('Revnovel 改写已取消')
    const chunkNumber = index + 1
    const segmentLabel = chunks.length === 1 ? '正文' : `第 ${chunkNumber}/${chunks.length} 段`
    input.reportProgress?.({
      message: `${segmentLabel}请求中…`,
      current: chunkNumber,
      total: chunks.length,
    })
    input.logger.log('info', 'Revnovel chunk request started', {
      event: 'revnovel.rewrite.chunk_started',
      data: { mode: input.mode, chunkIndex: chunkNumber, chunkCount: chunks.length, inputChars: chunks[index].text.length },
    })
    const startedAt = Date.now()
    try {
      const text = await rewriteText({ ...input, text: chunks[index].text })
      if (!text.trim()) throw new Error('Revnovel 返回了空正文')
      const durationMs = Date.now() - startedAt
      rewritten.push(text)
      input.logger.log('info', 'Revnovel chunk request completed', {
        event: 'revnovel.rewrite.chunk_completed',
        data: {
          mode: input.mode,
          chunkIndex: chunkNumber,
          chunkCount: chunks.length,
          inputChars: chunks[index].text.length,
          outputChars: text.length,
          durationMs,
        },
      })
      input.reportProgress?.({
        message: `${segmentLabel}完成 · ${formatDurationSeconds(durationMs)}`,
        current: chunkNumber,
        total: chunks.length,
      })
    } catch (error) {
      if (chunks.length === 1) throw error
      throw new Error(`第 ${chunkNumber}/${chunks.length} 段改写失败：${errorMessage(error)}`, { cause: error })
    }
  }
  if (chunks.length > 1) {
    input.reportProgress?.({ message: `正在合并 ${chunks.length} 段结果…`, current: chunks.length, total: chunks.length })
    input.logger.log('info', 'Revnovel merging rewritten chunks', {
      event: 'revnovel.rewrite.merging',
      data: { mode: input.mode, chunkCount: chunks.length },
    })
  }
  return joinRewrittenChunks(chunks, rewritten)
}

function formatDurationSeconds(durationMs) {
  const seconds = Math.max(1, Math.round(durationMs / 1_000))
  return seconds >= 60
    ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
    : `${seconds} 秒`
}

function splitRewriteText(text, maxChars = MAX_CHUNK_CHARS) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new TypeError('maxChars must be a positive integer')
  if (text.length <= maxChars) return [{ text, separatorAfter: '' }]

  const chunkCount = Math.ceil(text.length / maxChars)
  const chunks = []
  let start = 0
  for (let index = 1; index < chunkCount; index++) {
    const remaining = chunkCount - index
    const ideal = Math.round((text.length * index) / chunkCount)
    const min = Math.max(start + 1, text.length - remaining * maxChars)
    const max = Math.min(start + maxChars, text.length - remaining)
    const split = findSplitIndex(text, ideal, min, max)
    let leftEnd = split
    while (leftEnd > start && isWhitespace(text[leftEnd - 1])) leftEnd--
    let rightStart = split
    while (rightStart < text.length && isWhitespace(text[rightStart])) rightStart++
    if (leftEnd <= start) {
      leftEnd = split
      rightStart = split
    }
    const chunkText = text.slice(start, leftEnd)
    if (!chunkText.trim()) throw new Error('正文分段后出现空段')
    chunks.push({ text: chunkText, separatorAfter: text.slice(leftEnd, rightStart) })
    start = rightStart
  }
  const tail = text.slice(start)
  if (!tail.trim()) throw new Error('正文分段后出现空段')
  chunks.push({ text: tail, separatorAfter: '' })
  return chunks
}

function findSplitIndex(text, ideal, min, max) {
  const searchStart = Math.max(min, ideal - BOUNDARY_SEARCH_CHARS)
  const searchEnd = Math.min(max, ideal + BOUNDARY_SEARCH_CHARS)
  let bestIndex
  let bestPriority = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let index = searchStart; index <= searchEnd; index++) {
    if (splitsSurrogatePair(text, index)) continue
    const priority = boundaryPriority(text, index)
    if (priority === 0) continue
    const distance = Math.abs(index - ideal)
    if (priority > bestPriority || (priority === bestPriority && distance < bestDistance)) {
      bestIndex = index
      bestPriority = priority
      bestDistance = distance
    }
  }
  return bestIndex ?? safeSplitIndex(text, Math.min(max, Math.max(min, ideal)), min, max)
}

function boundaryPriority(text, index) {
  const paragraphTail = text.slice(Math.max(0, index - 4), index)
  if (/\r?\n\r?\n$/.test(paragraphTail)) return 4
  if (text[index - 1] === '\n') return 3
  const sentenceTail = text.slice(Math.max(0, index - 2), index)
  if (/[。！？!?；;…][”’」』）】]?$/.test(sentenceTail)) return 2
  if (/[，,、：:]$/.test(sentenceTail)) return 1
  if (isWhitespace(text[index - 1]) || isWhitespace(text[index])) return 1
  return 0
}

function safeSplitIndex(text, index, min, max) {
  let next = Math.min(max, Math.max(min, index))
  if (splitsSurrogatePair(text, next)) {
    if (next - 1 >= min) next--
    else if (next + 1 <= max) next++
  }
  return next
}

function splitsSurrogatePair(text, index) {
  if (index <= 0 || index >= text.length) return false
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF
}

function isWhitespace(char) {
  return char !== undefined && /\s/.test(char)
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

async function rewriteText(input) {
  const url = chatCompletionsUrl(input.baseUrl)
  const body = {
    messages: [{ role: 'user', content: input.text }],
    stream: true,
    ...(input.model ? { model: input.model } : {}),
  }
  const timeout = globalThis.AbortSignal.timeout(input.timeoutMs)
  const signal = globalThis.AbortSignal.any([input.signal, timeout])
  const response = await input.fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream, application/json',
      Authorization: `Bearer ${input.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    const detail = await readErrorDetail(response)
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('text/event-stream')) return await readSseText(response, signal)
  if (contentType.includes('application/json')) {
    const data = await response.json()
    const text = extractResponseText(data)
    if (text !== undefined) return text
    throw new Error('Revnovel 返回 JSON 中没有可识别的正文')
  }
  return await response.text()
}

function chatCompletionsUrl(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
}

async function readSseText(response, signal) {
  if (!response.body) throw new Error('Revnovel 响应没有可读取的流')
  const reader = response.body.getReader()
  const decoder = new globalThis.TextDecoder()
  let buffer = ''
  let result = ''
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const parsed = parseSseLine(line)
        if (parsed.done) return result
        if (parsed.text) result += parsed.text
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      const parsed = parseSseLine(buffer)
      if (parsed.text) result += parsed.text
    }
    return result
  } finally {
    reader.releaseLock()
  }
}

function parseSseLine(line) {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':') || trimmed.startsWith('event:') || trimmed.startsWith('id:')) return {}
  const raw = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
  if (!raw) return {}
  if (raw === '[DONE]') return { done: true }
  let data
  try { data = JSON.parse(raw) } catch { return {} }
  const text = extractResponseText(data)
  return text === undefined ? {} : { text }
}

function extractResponseText(data) {
  if (typeof data === 'string') return data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
  const delta = choice && typeof choice === 'object' ? choice.delta : undefined
  if (delta && typeof delta === 'object' && typeof delta.content === 'string') return delta.content
  if (choice && typeof choice === 'object' && typeof choice.text === 'string') return choice.text
  const message = choice && typeof choice === 'object' ? choice.message : undefined
  if (message && typeof message === 'object' && typeof message.content === 'string') return message.content
  if (typeof data.delta === 'string') return data.delta
  if (typeof data.text === 'string') return data.text
  if (typeof data.content === 'string') return data.content
  return undefined
}

async function readErrorDetail(response) {
  try {
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    const text = (await response.text()).slice(0, 1_000)
    if (!text) return ''
    if (contentType.includes('application/json')) {
      const data = JSON.parse(text)
      if (data && typeof data === 'object') {
        const error = data.error
        if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
        if (typeof data.message === 'string') return data.message
        if (typeof data.detail === 'string') return data.detail
      }
    }
    return text
  } catch {
    return ''
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export const __testing = {
  MAX_CHUNK_CHARS,
  chatCompletionsUrl,
  extractResponseText,
  joinRewrittenChunks,
  parseSseLine,
  readSseText,
  rewriteInChunks,
  rewriteText,
  splitRewriteText,
}
