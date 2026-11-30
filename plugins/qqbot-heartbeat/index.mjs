/**
 * qqbot-heartbeat — 群聊空闲心跳
 *
 * 不是定时播报：群里安静到阈值后，按概率唤醒一次当前群会话，
 * 由小鲸自己决定要不要用 qq_send 起个话头；不想说就安静结束。
 */
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'qqbot-heartbeat'
export const inject = ['agents']

const DEFAULTS = {
  enabled: true,
  groupId: '4FEE0F115B76CF1EF4AB19BD3F96672D',
  sessionId: 'e712faed-b1e6-4e9f-9dd1-f9c5812bc240',
  msgFile: '/Users/yangfan/PythonProject/dsh-qq/workspace-plus/dshqqbot/.qqbot/msg-content.jsonl',
  historyDir: '/Users/yangfan/PythonProject/dsh-qq/workspace-plus/dshqqbot/.qqbot/msg-history/group_4FEE0F115B76CF1EF4AB19BD3F96672D',
  stateFile: '/Users/yangfan/.dsh/qqbot-settings/heartbeat.json',
  quietMinutes: 20,
  maxQuietMinutes: 180,
  cooldownMinutes: 45,
  silentCooldownMinutes: 60,
  maxPerDay: 2,
  activeStart: 8,
  activeEnd: 24,
  chance: 0.35,
  tickSeconds: 300,
}

async function readState(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return {} }
}

async function writeState(file, state) {
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(state, null, 2), { mode: 0o600 })
  try { await chmod(file, 0o600) } catch { /* ignore */ }
}

async function recentGroupMessages(cfg, groupId) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  const rows = []
  let last = 0
  // 优先读 msg-history（按天滚动，始终是新的）；msg-content 只在没有 history 时兜底。
  try {
    const files = (await readdir(cfg.historyDir)).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-3)
    for (const f of files) {
      const text = await readFile(join(cfg.historyDir, f), 'utf8')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line)
          const at = Number(o.t || 0)
          if (o.me === true || String(o.s || '') === 'self') continue
          if (at > last) last = at
          if (at < cutoff) continue
          const who = String(o.n || o.s || '群友').slice(0, 20)
          const what = String(o.x || o.t || '').replace(/\s+/g, ' ').trim().slice(0, 160)
          if (what) rows.push({ at, line: `[${who}] ${what}` })
        } catch { /* ignore */ }
      }
    }
  } catch { /* fall back */ }
  if (!rows.length) {
    try {
      const text = await readFile(cfg.msgFile, 'utf8')
      for (const line of text.split('\n').slice(-500)) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line)
          if (String(o.p || '') !== `group:${groupId}`) continue
          if (o.me === true || String(o.s || '') === 'self') continue
          const at = Number(o.at || 0)
          if (at > last) last = at
          if (at < cutoff) continue
          const who = String(o.n || o.s || '群友').slice(0, 20)
          const what = String(o.t || '').replace(/\s+/g, ' ').trim().slice(0, 160)
          if (what) rows.push({ at, line: `[${who}] ${what}` })
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  rows.sort((a, b) => a.at - b.at)
  return { last, rows: rows.slice(-30).map(r => r.line) }
}

async function lastSelfAt(cfg) {
  let last = 0
  try {
    const files = (await readdir(cfg.historyDir)).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-3)
    for (const f of files) {
      const text = await readFile(join(cfg.historyDir, f), 'utf8')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line)
          if (o.me !== true && String(o.s || '') !== 'self') continue
          const t = Number(o.t || 0)
          if (t > last) last = t
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return last
}

function dayKey(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  let timer = null
  let running = false
  const logger = ctx.logger

  async function tick() {
    if (running || !cfg.enabled) return
    running = true
    try {
      const now = Date.now()
      const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(new Date(now)))
      if (hour < cfg.activeStart || hour >= cfg.activeEnd) return

      const state = await readState(cfg.stateFile)
      if (state.day !== dayKey()) { state.day = dayKey(); state.count = 0; state.lastSpokeAt = 0; delete state.pendingWakeAt }

      // 上一次唤醒是否真的产生了群消息？只有真的发了才计数。
      if (state.pendingWakeAt) {
        const selfAt = await lastSelfAt(cfg)
        if (selfAt >= Number(state.pendingWakeAt)) {
          state.count = Number(state.count || 0) + 1
          state.lastSpokeAt = selfAt
          state.lastCountedAt = now
          delete state.pendingWakeAt
          await writeState(cfg.stateFile, state)
          console.log(`[qqbot-heartbeat] 确认已开口（${new Date(selfAt).toLocaleTimeString('zh-CN')}），今日第 ${state.count} 次`)
        } else if (now - Number(state.pendingWakeAt) > 5 * 60_000) {
          delete state.pendingWakeAt
          state.lastSilentAt = now
          await writeState(cfg.stateFile, state)
          console.log('[qqbot-heartbeat] 上次唤醒没有产生消息，不计次（进入沉默冷却）')
        } else {
          return
        }
      }

      if (Number(state.count || 0) >= cfg.maxPerDay) return
      if (state.lastSpokeAt && now - Number(state.lastSpokeAt) < cfg.cooldownMinutes * 60_000) return
      if (state.lastSilentAt && now - Number(state.lastSilentAt) < cfg.silentCooldownMinutes * 60_000) return

      const recent = await recentGroupMessages(cfg, cfg.groupId)
      const lastMsg = recent.last
      const quietMin = lastMsg ? (now - lastMsg) / 60_000 : 9999
      if (quietMin < cfg.quietMinutes) return
      if (quietMin > cfg.maxQuietMinutes) return
      if (!recent.rows.length) return
      if (Math.random() >= cfg.chance) return

      const agents = ctx.get('agents')
      let agent = agents?.get?.(cfg.sessionId)
      if (!agent && typeof agents?.resume === 'function') {
        try {
          const h = await agents.resume({ resumeSessionId: cfg.sessionId })
          agent = h?.agent ?? agents.get?.(cfg.sessionId)
        } catch (e) {
          console.log('[qqbot-heartbeat] resume failed: ' + String(e?.message ?? e))
        }
      }
      if (!agent || typeof agent.followup !== 'function') {
        console.log('[qqbot-heartbeat] 目标会话没有 live agent，跳过')
        return
      }
      const status = String(agent.status ?? agent.phase ?? 'idle')
      if (status && status !== 'idle' && status !== 'ready') return

      const prompt = [
        '【系统心跳】群里已经安静了 ' + Math.floor(quietMin) + ' 分钟。',
        ...(state.lastSilentAt && now - Number(state.lastSilentAt) < 6 * 60 * 60_000
          ? ['上一次心跳你选择了沉默；这一次默认要开口，挑一个具体话题说一句。']
          : []),
        '只参考最近 24 小时的群聊，下面这些是最近的发言：',
        ...recent.rows,
        '更早的话题不要再提，不要翻旧账。',
        '注意：这是系统触发的心跳，不是群友发言。你在会话里输出的文字不会自动发到群里。',
        '这是一次主动搭话任务，默认要开口；只有在确实没有可接的话题、或现在明显不适合说话时，才选择沉默。',
        '从最近发言里挑一个具体的点接，不要泛泛问好、不要只复述别人刚说过的话：',
        '- 顺着最近话题接一句，或者把几个话题串起来；',
        '- 损友式调侃群友；群里本来就在互损时，可以带一点轻微粗口（卧槽/他妈的/滚），一条最多一处；',
        '- 不攻击外貌、家人、疾病、地域、性别、性取向，不威胁、不歧视、不刷屏；对方认真/难过时立刻收；',
        '- 如果最近 24 小时实在没意思，调用 bili_hot 或 bili_search 找一条 B 站视频，用 qq_send 发链接 + 一句推荐/吐槽；一次最多一条；',
        '如果要主动说话，必须调用 qq_send({ scope: "group", target: "' + cfg.groupId + '", text: "…" })，不要只在回复里写文字。',
        '最多 1~2 句，轻松自然，不要问“有人在吗”，不要刷屏。',
        '只有确实不说时才输出 SILENT，不要调用任何工具；不要连续两次都沉默。',
        '要说话就直接调用 qq_send，不要先解释。',
      ].join('\n')
      const msg = createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
      await agent.followup(msg)
      state.pendingWakeAt = now
      state.lastQuietMin = Math.floor(quietMin)
      await writeState(cfg.stateFile, state)
      console.log(`[qqbot-heartbeat] 已唤醒群会话（安静 ${Math.floor(quietMin)} 分钟），等待确认是否真的发出`)
    } catch (err) {
      console.warn('[qqbot-heartbeat] tick failed: ' + String(err?.message ?? err))
    } finally {
      running = false
    }
  }

  const start = () => {
    timer = setInterval(tick, Math.max(60, Number(cfg.tickSeconds || 300)) * 1000)
    timer.unref?.()
    setTimeout(tick, 15_000).unref?.()
  }
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => { start(); return () => clearInterval(timer) })
    else start()
  } catch {
    start()
  }
  console.log(`[qqbot-heartbeat] 已注册：安静 ${cfg.quietMinutes} 分钟、冷却 ${cfg.cooldownMinutes} 分钟、每日最多 ${cfg.maxPerDay} 次`)
}
