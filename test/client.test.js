import assert from 'node:assert/strict'
import test from 'node:test'
import { activate } from '../client.js'

const REWRITE_RPC = 'revnovel.narrative-rewriter.rewriteNode'
const COMMAND_ID = 'revnovel.rewrite-message'
const invocation = {
  sourceSurface: 'narrative.message.actions',
  workspaceId: 'workspace',
  timelineId: 'timeline-1',
  branchId: 'branch-1',
  nodeId: 'node-1',
  messageRole: 'assistant',
}

function createClientContext(options = {}) {
  const notifications = []
  const rpcCalls = []
  let handler
  const ctx = {
    commands: {
      register(id, callback) {
        assert.equal(id, COMMAND_ID)
        handler = callback
        return { dispose() {} }
      },
    },
    notifications: {
      async show(input) {
        if (options.notifyError) throw new Error('notify unavailable')
        notifications.push(input)
      },
    },
    rpc: {
      async call(name, params) {
        rpcCalls.push({ name, params })
        if (options.rpcError) throw options.rpcError
        return options.result ?? { nodeId: 'node-1', inputChars: 60, outputChars: 4 }
      },
    },
  }
  return {
    ctx,
    notifications,
    rpcCalls,
    run: async (context = invocation) => await handler(context),
  }
}

test('registers a native message command and invokes the rewrite RPC', async () => {
  const client = createClientContext()
  activate(client.ctx)
  assert.equal(typeof client.run, 'function')
  await client.run()
  assert.deepEqual(client.rpcCalls, [{
    name: REWRITE_RPC,
    params: { timelineId: 'timeline-1', branchId: 'branch-1', nodeId: 'node-1' },
  }])
  assert.equal(client.notifications.length, 2)
  assert.deepEqual(client.notifications[0], {
    id: 'revnovel-rewrite:node-1',
    message: '正在使用 Revnovel 修改正文…',
    description: '正在分段请求改写并写回当前叙事消息。',
    level: 'loading',
    persistent: true,
  })
  assert.deepEqual(client.notifications[1], {
    id: 'revnovel-rewrite:node-1',
    message: '正文已修改',
    description: '60 字 → 4 字',
    level: 'success',
  })
})

test('shows a failure notification and does not throw to the host', async () => {
  const client = createClientContext({ rpcError: new Error('HTTP 401: bad key') })
  activate(client.ctx)
  await client.run()
  assert.equal(client.rpcCalls.length, 1)
  assert.deepEqual(client.notifications.at(-1), {
    id: 'revnovel-rewrite:node-1',
    message: 'Revnovel 修改失败',
    description: 'HTTP 401: bad key',
    level: 'error',
  })
})

test('rejects incomplete command context without calling the RPC', async () => {
  const client = createClientContext()
  activate(client.ctx)
  await client.run({ ...invocation, nodeId: undefined })
  assert.equal(client.rpcCalls.length, 0)
  assert.equal(client.notifications.length, 1)
  assert.equal(client.notifications[0].level, 'error')
  assert.match(client.notifications[0].description, /Timeline、Branch 或 Node ID/)
})

test('deduplicates concurrent invocations for the same message', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const client = createClientContext()
  client.ctx.rpc.call = async (name, params) => {
    client.rpcCalls.push({ name, params })
    await gate
    return { nodeId: 'node-1', inputChars: 60, outputChars: 4 }
  }
  activate(client.ctx)
  const first = client.run()
  const second = client.run()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(client.rpcCalls.length, 1)
  release()
  await Promise.all([first, second])
  assert.equal(client.notifications.at(-1).level, 'success')
})

test('rewrite still runs when client notifications are unavailable', async () => {
  const client = createClientContext({ notifyError: true })
  activate(client.ctx)
  await client.run()
  assert.equal(client.rpcCalls.length, 1)
  assert.equal(client.notifications.length, 0)
})
