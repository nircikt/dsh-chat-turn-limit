/**
 * dsh-chat-turn-limit — DeepSeek Harness「N 轮自动压缩」插件。
 *
 * - 计数：当前会话表面（surface）里 `assistant/message` 的数量 = 模型请求次数。
 *   计数从会话日志推导，插件后装、会话恢复、进程重启都自动重建，不需要计数文件。
 * - 触发：在下一次模型采样前（`agent/pre-step`）发现计数 >= turnLimit 时，
 *   压缩较早的历史、保留最近一段原文；压缩后表面变小，计数自然归零。
 * - 压缩：走官方 `ctx.compaction.compactRegion()`（dsh-compaction 抽象服务），
 *   不自己写日志格式、不伪造 usage、不和 UI 相关字段打架；失败只记日志不打断回合，
 *   并发压缩由 dsh 的 compaction 锁互斥。
 */

export const name = 'chat-turn-limit'

/**
 * root ctx 里没有 compaction 服务：dsh 的压缩后端挂在 agent preset 层
 * （每个 agent 自己的 ctx）。所以本插件不做静态 inject，改为运行时从
 * `agent.ctx` 取服务；拿不到就跳过，插件本身不 pending。
 */
export const inject = []

const DEFAULTS = {
  /** 触发压缩的模型请求次数。 */
  turnLimit: 100,
  /** 压缩时保留的最近原文 token 预算（有 tokenMeter 时生效）。 */
  retainTokens: 32000,
  /** 没有 tokenMeter 或测量不可用时的兜底：保留最近 N 个表面节点。 */
  retainNodes: 8,
  /** 只对这些 provider id 生效；空数组 = 全部。 */
  providers: [],
  /** 压缩失败后，同一表面代际内的重试冷却毫秒数。 */
  retryCooldownMs: 60000,
  /** 完全不启用（保留行，方便临时关闭）。 */
  off: false,
}

/** 每个 session 的计数缓存：{ generation, length, count }。 */
const countMemo = new WeakMap()

/** 每个 session 的失败冷却时间戳。 */
const failedAt = new WeakMap()

/** 已经警告过「拿不到压缩服务」的 session，避免每步刷日志。 */
const warned = new WeakSet()

/**
 * dsh 的压缩后端挂在 agent preset 的隔离 realm 里
 * （agent.cordis.yml 的 compaction 组声明 isolate: { compaction: true }），
 * realm 外的 ctx 用 get() 取不到。但实现仍登记在共享的服务 store
 * （按 realm 私有 symbol 索引），dsh 自己的 preset 管理代码
 * （dsh-agent-preset-registry/mount.ts）也这样遍历。
 * 所以取值链：agent.ctx → root ctx → 共享 store 兜底。
 */
function compactionOf(ctx, agent) {
  const fromAgent = agent.ctx?.get?.('compaction')
  if (fromAgent) return fromAgent
  const fromRoot = ctx.get?.('compaction')
  if (fromRoot) return fromRoot
  const store = ctx.reflect?.store
  if (store !== undefined) {
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (impl !== undefined && impl.name === 'compaction' && impl.value !== undefined) {
        return impl.value
      }
    }
  }
  return undefined
}

function resolveConfig(raw) {
  const options = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const pick = (key, fallback, check) =>
    check(options[key]) ? options[key] : fallback
  return {
    turnLimit: pick('turnLimit', DEFAULTS.turnLimit, (v) => Number.isSafeInteger(v) && v > 0),
    retainTokens: pick('retainTokens', DEFAULTS.retainTokens, (v) => Number.isSafeInteger(v) && v >= 0),
    retainNodes: pick('retainNodes', DEFAULTS.retainNodes, (v) => Number.isSafeInteger(v) && v >= 1),
    providers: Array.isArray(options.providers)
      ? options.providers.filter((id) => typeof id === 'string' && id.length > 0)
      : DEFAULTS.providers,
    retryCooldownMs: pick('retryCooldownMs', DEFAULTS.retryCooldownMs, (v) => Number.isSafeInteger(v) && v >= 0),
    off: options.off === true,
  }
}

/** 表面里 `assistant/message` 的数量；按表面代际与长度增量维护。 */
function countReplies(session) {
  const surface = session.surface
  const nodes = surface.nodes
  const generation = surface.replaceGeneration
  let state = countMemo.get(session)
  if (!state || state.generation !== generation || nodes.length < state.length) {
    state = { generation, length: 0, count: 0 }
    countMemo.set(session, state)
  }
  for (let index = state.length; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event !== undefined && event.type === 'assistant/message') state.count += 1
  }
  state.length = nodes.length
  return state.count
}

/** 表面第一个节点是否是 system/message（压缩范围不能包含它）。 */
function hasSystemHead(session, seq) {
  const event = session.eventAt(seq)
  return event !== undefined && event.type === 'system/message'
}

/** 切点 beforeIndex 是否安全：没有未配对的 assistant 工具调用跨过此切点。 */
function balancedBefore(session, nodes, first, beforeIndex) {
  let open = 0
  for (let index = first; index < beforeIndex; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event === undefined) return false
    if (event.type === 'assistant/message') {
      const content = event.data.message.content
      for (const block of content) {
        if (block.type === 'tool-call') open += 1
      }
    } else if (event.type === 'tool/result') {
      open -= 1
      if (open < 0) return false
    }
  }
  return open === 0
}

/** 用 token-meter 估算最近保留预算对应的切点；不可用时返回 null。 */
function tokenCut(ctx, session, nodes, first, retainTokens) {
  const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
  if (!meter || typeof meter.measure !== 'function') return null
  try {
    const measurement = meter.measure(session)
    const priced = measurement?.nodes
    if (!Array.isArray(priced) || priced.length !== nodes.length) return null
    for (let index = 0; index < nodes.length; index += 1) {
      if (priced[index]?.seq !== nodes[index]) return null
    }
    let accumulated = 0
    for (let index = nodes.length - 1; index >= first; index -= 1) {
      accumulated += priced[index]?.tokens ?? 0
      if (accumulated >= retainTokens) return index
    }
    return first
  } catch {
    return null
  }
}

/**
 * 选择要压缩的范围：从第一个非 system 节点开始，到最近保留切点之前。
 * @returns {{ start: any, end: any, keepFrom: number } | null}
 */
function selectRange(ctx, session, config) {
  const nodes = session.surface.nodes
  if (nodes.length < 3) return null
  const first = hasSystemHead(session, nodes[0]) ? 1 : 0
  if (nodes.length - first < 2) return null

  const tokenIndex = tokenCut(ctx, session, nodes, first, config.retainTokens)
  // 保留预算覆盖了整段历史（tokenIndex 落在开头）时不该压缩。
  if (tokenIndex !== null && tokenIndex <= first + 1) return null
  let keepFrom = tokenIndex !== null
    ? tokenIndex
    : nodes.length - Math.max(1, config.retainNodes)
  keepFrom = Math.min(Math.max(keepFrom, first + 2), nodes.length)
  while (keepFrom >= first + 2 && !balancedBefore(session, nodes, first, keepFrom)) keepFrom -= 1
  // 至少压缩两个节点，且切点必须落在表面内部（保留至少一个节点）。
  if (keepFrom < first + 2 || keepFrom >= nodes.length) return null
  return { start: nodes[first], end: nodes[keepFrom - 1], keepFrom }
}

/** 判断该 session 的当前路由是否在 providers 白名单内。 */
function providerAllowed(session, config) {
  if (config.providers.length === 0) return true
  const header = session.requestHeader?.()
  const provider = header?.config?.provider
  return typeof provider === 'string' && config.providers.includes(provider)
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (config.off) return

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const session = agent.session
    if (signal?.aborted || !providerAllowed(session, config)) return next()

    const count = countReplies(session)
    if (count < config.turnLimit) return next()

    const failed = failedAt.get(session)
    if (failed !== undefined && Date.now() - failed < config.retryCooldownMs) return next()

    const compaction = compactionOf(ctx, agent)
    if (!compaction) {
      if (!warned.has(session)) {
        warned.add(session)
        ctx.logger?.warn?.('chat-turn-limit: compaction service not mounted on this agent; nothing to trigger')
      }
      return next()
    }

    const range = selectRange(ctx, session, config)
    if (range === null) {
      failedAt.set(session, Date.now())
      ctx.logger?.warn?.('chat-turn-limit: no compactable balanced range; retrying later')
      return next()
    }

    try {
      const result = await compaction.compactRegion(range.start, range.end, agent, signal)
      failedAt.delete(session)
      countMemo.delete(session)
      ctx.logger?.info?.(
        `chat-turn-limit: compacted ${result.shadowedSeqs.length} nodes `
        + `(~${result.shadowedTokenCount} tokens) after ${count} model requests, `
        + `surface keeps ${session.surface.nodes.length} nodes`,
      )
    } catch (error) {
      failedAt.set(session, Date.now())
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`chat-turn-limit: compaction failed (${message}); continuing the turn`)
    }
    return next()
  })
}
