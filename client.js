const REWRITE_RPC_NAME = 'revnovel.narrative-rewriter.rewriteNode'
const REWRITE_COMMAND_ID = 'revnovel.rewrite-message'

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readRewriteSummary(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const inputChars = typeof result.inputChars === 'number' ? result.inputChars : undefined
  const outputChars = typeof result.outputChars === 'number' ? result.outputChars : undefined
  if (inputChars === undefined && outputChars === undefined) return undefined
  if (inputChars !== undefined && outputChars !== undefined) {
    return `${inputChars} 字 → ${outputChars} 字`
  }
  return outputChars !== undefined ? `输出 ${outputChars} 字` : `输入 ${inputChars} 字`
}

async function notify(ctx, input) {
  try {
    await ctx.notifications?.show?.(input)
    return true
  } catch {
    return false
  }
}

export function activate(ctx) {
  const pending = new Set()
  return ctx.commands.register(REWRITE_COMMAND_ID, async context => {
    const timelineId = nonEmptyString(context?.timelineId)
    const branchId = nonEmptyString(context?.branchId)
    const nodeId = nonEmptyString(context?.nodeId)
    if (!timelineId || !branchId || !nodeId) {
      await notify(ctx, {
        message: 'Revnovel 修改正文失败',
        description: '当前消息缺少 Timeline、Branch 或 Node ID。',
        level: 'error',
      })
      return
    }

    const pendingKey = `${timelineId}:${branchId}:${nodeId}`
    if (pending.has(pendingKey)) return
    pending.add(pendingKey)

    const notificationId = `revnovel-rewrite:${nodeId}`
    await notify(ctx, {
      id: notificationId,
      message: '正在使用 Revnovel 修改正文…',
      description: '正在分段请求改写并写回当前叙事消息。',
      level: 'loading',
      persistent: true,
    })

    try {
      const result = await ctx.rpc.call(REWRITE_RPC_NAME, { timelineId, branchId, nodeId })
      const summary = readRewriteSummary(result)
      await notify(ctx, {
        id: notificationId,
        message: '正文已修改',
        ...(summary ? { description: summary } : {}),
        level: 'success',
      })
    } catch (error) {
      await notify(ctx, {
        id: notificationId,
        message: 'Revnovel 修改失败',
        description: errorMessage(error),
        level: 'error',
      })
    } finally {
      pending.delete(pendingKey)
    }
  })
}
