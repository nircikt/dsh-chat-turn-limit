/**
 * dsh-chat-turn-limit 单元测试（node --test，无第三方依赖）。
 *
 * 用最小 mock 驱动 agent/pre-step 监听器，覆盖：
 * 阈值边界、表面计数、范围选择（保留尾部/工具配对/系统头）、
 * provider 过滤、失败冷却、压缩后计数归零。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

const text = (value) => ({ type: 'text', text: value })
const toolCall = (name = 'bash') => ({ type: 'tool-call', id: name, name, arguments: '{}' })

const EVENTS = {
  system: { type: 'system/message', data: { message: { content: [text('sys')] } } },
  user: { type: 'user/message', data: { message: { content: [text('hi')] } } },
  reply: { type: 'assistant/message', data: { message: { content: [text('ok')] } } },
  call: { type: 'assistant/message', data: { message: { content: [toolCall()] } } },
  result: { type: 'tool/result', data: {} },
}

/** 构造一个够用的 Session mock：surface.nodes 是 seq 列表，eventAt 按 seq 查事件。 */
function makeSession(types, header) {
  const nodes = types.map((_, index) => index + 1)
  const bySeq = new Map(nodes.map((seq, index) => [seq, EVENTS[types[index]]]))
  return {
    id: 'session-1',
    surface: { nodes, replaceGeneration: 0 },
    eventAt(seq) {
      return bySeq.get(seq)
    },
    requestHeader() {
      return header
    },
  }
}

function makeCtx(tokenMeter) {
  const listeners = new Map()
  const calls = []
  const logs = { info: [], warn: [] }
  const compaction = {
    async compactRegion(start, end) {
      calls.push({ start, end })
      return { shadowedSeqs: [start, end], shadowedTokenCount: 123 }
    },
  }
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
    },
    get(name) {
      return name === 'tokenMeter' ? tokenMeter : undefined
    },
    logger: {
      info(message) { logs.info.push(message) },
      warn(message) { logs.warn.push(message) },
    },
    compaction,
    // dsh 的压缩后端挂在 agent preset 层：agent.ctx 才有 compaction。
    _agentCompaction: compaction,
    _listeners: listeners,
    _calls: calls,
    _logs: logs,
  }
  return ctx
}

/** 驱动一次 pre-step。 */
async function step(ctx, session) {
  const handler = ctx._listeners.get('agent/pre-step')
  assert.equal(typeof handler, 'function', 'agent/pre-step listener registered')
  let nextCalls = 0
  const agent = {
    session,
    ctx: {
      get(name) {
        return name === 'compaction' ? ctx._agentCompaction : undefined
      },
    },
  }
  const decision = await handler(
    { agent, signal: new AbortController().signal },
    async () => {
      nextCalls += 1
      return { kind: 'continue' }
    },
  )
  return { decision, nextCalls }
}

test('阈值以下不压缩', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 3 })
  const session = makeSession(['user', 'reply'])
  const { nextCalls } = await step(ctx, session)
  assert.equal(nextCalls, 1)
  assert.equal(ctx._calls.length, 0)
})

test('达到阈值触发压缩且保留尾部', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 3, retainNodes: 2 })
  // user + 6 个模型回复 = 7 个表面节点
  const session = makeSession(['user', 'reply', 'reply', 'reply', 'reply', 'reply', 'reply'])
  const { nextCalls } = await step(ctx, session)
  assert.equal(nextCalls, 1)
  assert.equal(ctx._calls.length, 1)
  const [{ start, end }] = ctx._calls
  assert.equal(start, 1, '从第一个非 system 节点开始')
  assert.equal(end, 5, '保留最后 2 个节点（seq 6..7）')
})

test('默认阈值 100：99 条回复不触发、100 条触发', async () => {
  const below = makeCtx()
  apply(below, {})
  const replies = Array.from({ length: 99 }, () => 'reply')
  await step(below, makeSession(replies))
  assert.equal(below._calls.length, 0)

  const at = makeCtx()
  apply(at, {})
  await step(at, makeSession([...replies, 'reply']))
  assert.equal(at._calls.length, 1, '100 条回复时压缩')
})

test('system 头不进入压缩范围', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 2, retainNodes: 1 })
  const session = makeSession(['system', 'user', 'reply', 'reply'])
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1)
  assert.equal(ctx._calls[0].start, 2, '跳过 system 节点（seq 1）')
})

test('切点不拆开工具调用配对，无平衡切点时跳过', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 1, retainNodes: 1 })
  // user, assistant(tool-call), tool/result —— 唯一切点会把调用与结果拆开
  const session = makeSession(['user', 'call', 'result'])
  await step(ctx, session)
  assert.equal(ctx._calls.length, 0, '没有平衡切点时不压缩')
  assert.ok(ctx._logs.warn.some((line) => line.includes('no compactable balanced range')))
})

test('切点回退到安全的配对边界', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 2, retainNodes: 1 })
  // user, reply, assistant(tool-call), tool/result
  const session = makeSession(['user', 'reply', 'call', 'result'])
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1)
  assert.equal(ctx._calls[0].end, 2, '回退到 reply 之后，不拆开 call/result')
})

test('工具对完整时正常压缩', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 2, retainNodes: 1 })
  // user, assistant(tool-call), tool/result, assistant(text)
  const session = makeSession(['user', 'call', 'result', 'reply'])
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1)
  assert.equal(ctx._calls[0].start, 1)
  assert.equal(ctx._calls[0].end, 3, '压缩到 tool/result，保留最后一条回复')
})

test('providers 过滤', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 2, providers: ['magpie'] })
  await step(ctx, makeSession(['user', 'reply', 'reply'], { config: { provider: 'sf' } }))
  assert.equal(ctx._calls.length, 0)

  const allowed = makeCtx()
  apply(allowed, { turnLimit: 2, providers: ['magpie'] })
  await step(allowed, makeSession(['user', 'reply', 'reply'], { config: { provider: 'magpie' } }))
  assert.equal(allowed._calls.length, 1)
})

test('压缩失败不打断回合，冷却期内不重试', async () => {
  const ctx = makeCtx()
  ctx.compaction.compactRegion = async () => {
    throw new Error('busy')
  }
  apply(ctx, { turnLimit: 2, retryCooldownMs: 60000 })
  const session = makeSession(['user', 'reply', 'reply'])
  const first = await step(ctx, session)
  assert.equal(first.nextCalls, 1)
  assert.ok(ctx._logs.warn.some((line) => line.includes('compaction failed')))

  const second = await step(ctx, session)
  assert.equal(second.nextCalls, 1, '冷却期内仍继续回合')
})

test('tokenMeter 决定保留切点', async () => {
  const session = makeSession(['user', 'reply', 'reply', 'reply', 'reply'])
  const tokenMeter = {
    measure() {
      return {
        nodes: session.surface.nodes.map((seq, index) => ({
          seq,
          tokens: index >= 3 ? 5000 : 100,
        })),
      }
    },
  }
  const ctx = makeCtx(tokenMeter)
  apply(ctx, { turnLimit: 2, retainTokens: 4000 })
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1)
  assert.equal(ctx._calls[0].end, 4, '保留最后两个节点（各 5000 tokens ≥ 预算）')
})

test('压缩后表面缩小，计数归零，不会重复压缩', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 3, retainNodes: 1 })
  const session = makeSession(['user', 'reply', 'reply', 'reply'])
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1)

  // 模拟压缩成功后的表面：摘要 + 保留的尾部节点
  session.surface = { nodes: [7, 8], replaceGeneration: 1 }
  session.eventAt = (seq) => (seq === 8 ? EVENTS.reply : EVENTS.user)
  await step(ctx, session)
  assert.equal(ctx._calls.length, 1, '缩小后的表面不再达到阈值')
})

test('agent 平面没有压缩服务时跳过，只警告一次', async () => {
  const ctx = makeCtx()
  apply(ctx, { turnLimit: 2 })
  ctx._agentCompaction = undefined
  const session = makeSession(['user', 'reply', 'reply'])
  const first = await step(ctx, session)
  assert.equal(first.nextCalls, 1, '回合继续')
  assert.equal(ctx._calls.length, 0, '不压缩')
  assert.ok(ctx._logs.warn.some((line) => line.includes('compaction service not mounted')))
  const warnings = ctx._logs.warn.length
  await step(ctx, session)
  assert.equal(ctx._logs.warn.length, warnings, '同一会话不重复警告')
})

test('root ctx 兜底取压缩服务', async () => {
  const ctx = makeCtx()
  ctx._agentCompaction = undefined
  ctx.get = (name) => (name === 'compaction' ? ctx.compaction : undefined)
  apply(ctx, { turnLimit: 2 })
  await step(ctx, makeSession(['user', 'reply', 'reply']))
  assert.equal(ctx._calls.length, 1)
})

test('共享 store 兜底取隔离 realm 的压缩服务', async () => {
  const ctx = makeCtx()
  ctx._agentCompaction = undefined
  ctx.get = () => undefined // agent 与 root 都取不到（realm 隔离）
  ctx.reflect = { store: { [Symbol('compaction')]: { name: 'compaction', value: ctx.compaction } } }
  apply(ctx, { turnLimit: 2 })
  await step(ctx, makeSession(['user', 'reply', 'reply']))
  assert.equal(ctx._calls.length, 1, '从共享 store 找到隔离 realm 的服务')
})
