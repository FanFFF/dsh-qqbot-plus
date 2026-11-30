/**
 * qqbot-token-tool — report token usage for the current QQ session.
 *
 * Data sources:
 *   - ctx.tokenMeter.measure(session)         current context pressure
 *   - sessionProjections tokenUsage           cumulative provider usage
 *   - sessionProjections contextPressure      projected prompt / context window
 */
export const name = 'qqbot-token-tool'
export const inject = ['tools']

const TOOL_NAME = 'token_usage'

function num(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return '0'
  return Math.round(v).toLocaleString('en-US')
}

function pct(a, b) {
  const x = Number(a), y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y) || y <= 0) return ''
  return ` (${(x / y * 100).toFixed(1)}%)`
}

export function apply(ctx) {
  const tools = ctx.get('tools')
  if (!tools?.register) {
    ctx.logger?.warn('[qqbot-token-tool] tools 服务不可用，工具未注册')
    return
  }

  const definition = {
    name: TOOL_NAME,
    description: 'Report token usage for the current QQ session and the current context pressure. '
      + 'Use this when the user asks how many tokens this conversation used, how much context is left, '
      + 'or what the current turn/request cost. Returns session cumulative usage, the last request, '
      + 'and the projected prompt size versus the context window. Numbers are estimates from the DSH '
      + 'token meter; do not invent other numbers.',
    parameters: {
      type: 'object',
      properties: {
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: 'summary=one compact report; full=include cache buckets and last-request details.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const session = exec?.agent?.session
      if (!session) return { text: '拿不到当前会话，无法统计 token。' }

      const meter = ctx.get('tokenMeter')
      const projections = ctx.get('sessionProjections')
      const detail = args?.detail === 'full' ? 'full' : 'summary'

      let usage = null
      let pressure = null
      let measurement = null
      try { usage = projections?.stateOf?.(session, 'tokenUsage') ?? null } catch { /* ignore */ }
      try { pressure = projections?.stateOf?.(session, 'contextPressure') ?? null } catch { /* ignore */ }
      try { measurement = meter?.measure?.(session) ?? null } catch { /* ignore */ }

      if (!usage && !pressure && !measurement) {
        return { text: 'Token 统计服务不可用（tokenMeter / sessionProjections 未挂载）。' }
      }

      const t = usage?.totals
      const total = t ? (t.uncachedInputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens) : null
      const lines = ['【Token 用量】本会话']
      if (t) {
        lines.push(`累计：未缓存输入 ${num(t.uncachedInputTokens)}｜缓存读 ${num(t.cacheReadTokens)}｜输出 ${num(t.outputTokens)}｜合计 ${num(total)}`)
        if (detail === 'full') {
          lines.push(`缓存：读 ${num(t.cacheReadTokens)}｜写 ${num(t.cacheWriteTokens)}`)
        }
      } else if (measurement) {
        lines.push(`累计：约 ${num(measurement.totalTokens)}（按当前上下文估算）`)
      }

      if (usage?.last) {
        const b = usage.last.buckets
        lines.push(`最近一次请求：turn ${usage.last.turn} / step ${usage.last.step}｜未缓存输入 ${num(b.uncachedInputTokens)}｜缓存读 ${num(b.cacheReadTokens)}｜输出 ${num(b.outputTokens)}｜合计 ${num(b.uncachedInputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens)}`)
      }

      const projected = pressure?.projectedTokens ?? pressure?.surfaceTokens ?? measurement?.totalTokens
      const window = pressure?.contextWindow
      if (projected !== undefined) {
        lines.push(`当前上下文：约 ${num(projected)} tokens${window ? ` / ${num(window)}${pct(projected, window)}` : ''}`)
      }
      if (pressure?.pressureTokens !== undefined && detail === 'full') {
        lines.push(`最近一次 prompt 实测：${num(pressure.pressureTokens)} tokens`)
      }
      if (measurement?.surfaceTokens !== undefined && detail === 'full') {
        lines.push(`当前 surface：${num(measurement.surfaceTokens)} tokens（${measurement.nodes?.length ?? 0} 个节点）`)
      }

      lines.push('')
      lines.push('注：累计值来自 provider 上报的 usage；上下文压力是 DSH 的估算值，不是账单。')
      return { text: lines.join('\n') }
    },
  }

  tools.register(definition)
  console.log(`[qqbot-token-tool] ${TOOL_NAME} 已注册`)
  ctx.logger?.info(`[qqbot-token-tool] ${TOOL_NAME} 已注册`)
}
