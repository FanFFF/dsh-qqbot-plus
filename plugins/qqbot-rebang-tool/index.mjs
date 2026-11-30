/**
 * qqbot-rebang-tool — daily hot lists from rebang.today's public API.
 *
 * Source: https://api.rebang.today/v1/items
 * The site is an aggregator; each tab is one platform.
 */
export const name = 'qqbot-rebang-tool'
export const inject = ['tools']

const TOOL = 'rebang_hot'
const API = 'https://rebang.today/api/latest-list'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'

/** tab configs mirrored from the existing hotopic crawler (auto_price/src/hotopic_alg). */
const SOURCES = {
  weibo: { name: '微博', params: { tab: 'weibo', sub_tab: 'search' } },
  zhihu: { name: '知乎', params: { tab: 'zhihu' } },
  douyin: { name: '抖音', params: { tab: 'douyin' } },
  bilibili: { name: 'B站', official: true },
  baidu: { name: '百度', params: { tab: 'baidu', sub_tab: 'realtime' } },
  toutiao: { name: '今日头条', params: { tab: 'toutiao' } },
  'tencent-news': { name: '腾讯新闻', params: { tab: 'tencent-news', sub_tab: 'hot' } },
  'douban-community': { name: '豆瓣', params: { tab: 'douban-community', sub_tab: 'discussion' } },
  ithome: { name: 'IT之家', params: { tab: 'ithome', sub_tab: 'today' } },
  '36kr': { name: '36氪', params: { tab: '36kr', sub_tab: 'hotlist' } },
  sspai: { name: '少数派', params: { tab: 'sspai', sub_tab: 'hottest' } },
  thepaper: { name: '澎湃新闻', params: { tab: 'thepaper', sub_tab: 'hot' } },
}

let biliLabel = 'B站官方热门'
const cache = new Map()
const TTL_MS = 5 * 60_000

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function parseList(data) {
  const raw = data?.list
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return [] }
  }
  return []
}

function heatOf(it) {
  if (it?.heat_str) return clean(it.heat_str)
  if (it?.label) return clean(it.label)
  if (Number.isFinite(Number(it?.heat_num))) {
    const n = Number(it.heat_num)
    if (n >= 10000) return `${(n / 10000).toFixed(1)}万`
    return String(n)
  }
  if (it?.hot_num !== undefined) return `${it.hot_num}`
  if (Number.isFinite(Number(it?.view))) {
    const n = Number(it.view)
    if (n >= 10000) return `${(n / 10000).toFixed(1)}万播放`
    return `${n} 播放`
  }
  if (Number.isFinite(Number(it?.danmaku))) return `${Number(it.danmaku)} 弹幕`
  return ''
}

async function fetchBiliDirect(limit, timeoutMs, mode = 'popular') {
  const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/', accept: 'application/json' }
  const get = async (url) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`bilibili HTTP ${res.status}`)
    const json = await res.json()
    if (json?.code !== 0) throw new Error(`bilibili code ${json?.code ?? '?'}`)
    return json?.data?.list ?? []
  }
  const map = (list) => list.slice(0, Math.max(limit, 3)).map(v => ({
    title: clean(v.title),
    url: v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : '',
    heat: (v.stat?.view ?? v.play) ? `${(Number(v.stat?.view ?? v.play) / 10000).toFixed(1)}万播放` : '',
  })).filter(x => x.title)

  const popular = async () => {
    const items = map(await get('https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1'))
    if (items.length >= 3) { biliLabel = 'B站官方热门'; return items }
    return []
  }
  const ranking = async () => {
    try {
      const items = map(await get('https://api.bilibili.com/x/web-interface/ranking?rid=0&day=3'))
      if (items.length >= 3) { biliLabel = 'B站官方排行榜'; return items }
    } catch { /* try v2 */ }
    try {
      const items = map(await get('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all'))
      if (items.length >= 3) { biliLabel = 'B站官方排行榜'; return items }
    } catch { /* ignore */ }
    return []
  }

  if (mode === 'ranking') {
    const r = await ranking()
    if (r.length) return r
    const p = await popular()
    if (p.length) return p
    return []
  }
  const p = await popular()
  if (p.length) return p
  const r = await ranking()
  if (r.length) return r
  return []
}

async function fetchSource(key, cfg, limit, timeoutMs, options = {}) {
  if (cfg.official) {
    const mode = options.biliMode === 'ranking' ? 'ranking' : 'popular'
    const cacheKey = `${key}:${mode}`
    const hit = cache.get(cacheKey)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.items
    const items = await fetchBiliDirect(Math.max(limit, 3), timeoutMs, mode)
    if (items.length >= 3) cache.set(cacheKey, { at: Date.now(), items })
    return items
  }
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items
  const params = new URLSearchParams({ ...cfg.params, page: '1', page_size: '20', list_mode: '2' })
  const res = await fetch(`${API}?${params}`, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  if (json?.code !== 200) throw new Error(`code ${json?.code ?? '?'} ${json?.msg ?? ''}`)
  const build = () => parseList(json.data).slice(0, Math.max(limit, 3)).map(it => ({
    title: clean(it.title || it.word || it.name),
    url: clean(it.www_url || it.url || it.link || (it.bvid ? `https://www.bilibili.com/video/${it.bvid}` : '')),
    heat: heatOf(it),
  })).filter(x => x.title)

  let items = build()
  // A transient partial list (1-2 items) is common on the aggregator. Refetch once
  // instead of caching a short list for five minutes.
  if (items.length < 3) {
    await new Promise(r => setTimeout(r, 800))
    try {
      const retry = await fetch(`${API}?${params}`, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (retry.ok) {
        const j2 = await retry.json()
        if (j2?.code === 200) items = parseList(j2.data).slice(0, Math.max(limit, 3)).map(it => ({
          title: clean(it.title || it.word || it.name),
          url: clean(it.www_url || it.url || it.link || (it.bvid ? `https://www.bilibili.com/video/${it.bvid}` : '')),
          heat: heatOf(it),
        })).filter(x => x.title)
      }
    } catch { /* keep first result */ }
  }
  if (items.length >= 3) cache.set(key, { at: Date.now(), items })
  return items
}

function format(result, limit, keys = [], label = biliLabel) {
  const lines = [`【今日热榜】${new Date().toLocaleDateString('zh-CN')}`]
  let total = 0
  for (const [key, cfg] of Object.entries(SOURCES)) {
    const items = result[key]
    if (!items?.length) continue
    lines.push('', `## ${cfg.name}`)
    items.slice(0, limit).forEach((it, i) => {
      total += 1
      lines.push(`${i + 1}. ${it.title}${it.heat ? `（${it.heat}）` : ''}`)
      if (it.url) lines.push(`   ${it.url}`)
    })
  }
  if (total === 0) lines.push('', '没有拉到热榜数据，可能是接口临时不可用。')
  const onlyBili = keys.length === 1 && keys[0] === 'bilibili'
  const biliApi = label.includes('排行榜')
    ? 'https://api.bilibili.com/x/web-interface/ranking?rid=0&day=3'
    : 'https://api.bilibili.com/x/web-interface/popular'
  const hasBili = keys.includes('bilibili')
  lines.push('', onlyBili
    ? `数据源：${label}\n接口：${biliApi}`
    : hasBili
      ? `数据源：B站=${label}（${biliApi}）；其它平台=rebang.today`
      : '数据源：rebang.today')
  return lines.join('\n')
}

export function apply(ctx) {
  const tools = ctx.get('tools')
  if (!tools?.register) {
    ctx.logger?.warn('[qqbot-rebang-tool] tools 服务不可用，工具未注册')
    return
  }
  const timeoutMs = 12000

  const definition = {
    name: TOOL,
    description: 'Read today\'s aggregated hot lists from rebang.today (Weibo, Zhihu, Douyin, Bilibili (official popular feed by default; optional ranking), Baidu, Toutiao, Tencent News, Douban, ITHome, 36Kr, SSPAI, ThePaper). Use this when the user asks for 今日热榜/全网热搜/热点榜单. Optionally pass source (weibo/zhihu/douyin/bilibili/baidu/toutiao/...) to read one platform. Returns titles, heat and links. For Bilibili, popular is the official hot feed (closest to the app); ranking uses the official 3-day ranking when the newer ranking endpoint is risk-controlled.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Optional platform key: weibo, zhihu, douyin, bilibili, baidu, toutiao, tencent-news, douban-community, ithome, 36kr, sspai, thepaper. Default=all.' },
        limit: { type: 'integer', description: 'Items per platform (minimum 3, default 3 for all, 5 for one platform; max 10).' },
        bili_mode: { type: 'string', enum: ['popular', 'ranking'], description: 'Bilibili mode: popular=official hot feed (default, closer to the app), ranking=official ranking (3-day when v2 is risk-controlled).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const source = clean(args.source).toLowerCase()
      const biliMode = args.bili_mode === 'ranking' ? 'ranking' : 'popular'
      const keys = source && source !== 'all' ? [source] : Object.keys(SOURCES)
      const defaultLimit = source && source !== 'all' ? 5 : 3
      const limit = Math.min(Math.max(Number(args.limit) || defaultLimit, 3), 10)
      for (const key of keys) {
        if (!SOURCES[key]) throw new Error(`未知来源：${key}。可用：${Object.keys(SOURCES).join(', ')}`)
      }
      const entries = await Promise.all(keys.map(async (key) => {
        try {
          return [key, await fetchSource(key, SOURCES[key], limit, timeoutMs, { biliMode })]
        } catch (e) {
          return [key, []]
        }
      }))
      const result = Object.fromEntries(entries)
      return { text: format(result, limit, keys, biliLabel) }
    },
  }

  tools.register(definition)
  console.log(`[qqbot-rebang-tool] ${TOOL} 已注册`)
  ctx.logger?.info(`[qqbot-rebang-tool] ${TOOL} 已注册`)
}
