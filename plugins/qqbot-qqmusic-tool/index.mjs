/**
 * qqbot-qqmusic-tool — read QQ Music share cards / song metadata + lyrics.
 *
 * Uses QQ Music's public web endpoints (no login):
 *   - fcg_play_single_song.fcg  → title, singers, album, duration, release date
 *   - fcg_query_lyric_new.fcg   → LRC lyrics
 *
 * It does NOT download or bypass copyright-protected audio.
 */
export const name = 'qqbot-qqmusic-tool'
export const inject = ['tools']

const TOOL = 'qqmusic_read'
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function parseTarget(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return {}
  let url
  try { url = new URL(s) } catch { url = null }
  if (url) {
    const q = url.searchParams
    return {
      songmid: clean(q.get('songmid') || q.get('media_mid') || ''),
      songid: clean(q.get('songid') || ''),
      url: s,
    }
  }
  return { songmid: /^[0-9A-Za-z]{10,20}$/.test(s) ? s : '', songid: /^\d+$/.test(s) ? s : '', url: '' }
}

async function getJson(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer: 'https://y.qq.com/', accept: 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

function lrcLines(lrc) {
  return String(lrc ?? '')
    .split('\n')
    .map(line => line.replace(/^\[[^\]]+\]\s*/, '').trim())
    .filter(line => {
      if (!line) return false
      if (/^(作词|作曲|词|曲|编曲|制作人|制作|吉他|贝斯|鼓手|和声|弦乐|弦乐团|录音|录音师|主唱|人声|配唱|混音|母带|监制|出品|发行|OP|SP|音乐总监|统筹|企划|封面|设计|演唱|词曲)[：:]/.test(line)) return false
      if (/^(主唱|乐器|弦乐|人声)?录音师[：:]/.test(line)) return false
      if (/^混音\s*[\/／]\s*母带[：:]/.test(line)) return false
      return true
    })
}

function fmtDuration(sec) {
  const n = Number(sec) || 0
  const m = Math.floor(n / 60), s = n % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function apply(ctx) {
  const tools = ctx.get('tools')
  if (!tools?.register) {
    ctx.logger?.warn('[qqbot-qqmusic-tool] tools 服务不可用，工具未注册')
    return
  }
  const timeoutMs = 20000

  const definition = {
    name: TOOL,
    description: 'Read a QQ Music share card or song link. Extracts songmid/songid, then returns title, singers, album, release date, duration and a lyrics excerpt. Use this when a QQ message contains a i.y.qq.com / QQ Music card. It does not download copyrighted audio or bypass paid playback.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'QQ Music share URL, songmid (003xIl0w0kepGm), or numeric songid.' },
        lyrics_limit: { type: 'integer', description: 'Max lyric lines (default 40, max 80; 0=no lyrics).' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const target = String(args.target ?? '').trim()
      if (!target) throw new Error('qqmusic_read: target 不能为空')
      const parsed = parseTarget(target)
      let songmid = parsed.songmid
      let songid = parsed.songid

      // If we only have a numeric songid, resolve it through the share page's own metadata.
      let song = null
      if (songmid) {
        const info = await getJson(`https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(songmid)}&format=json`, timeoutMs)
        song = info?.data?.[0]
      }
      if (!song && songid) {
        // The single-song endpoint also accepts songid on many deployments; try it.
        const info = await getJson(`https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songid=${encodeURIComponent(songid)}&format=json`, timeoutMs).catch(() => null)
        song = info?.data?.[0]
      }
      if (!song) {
        return { text: `没有解析出 QQ 音乐歌曲信息：${target}\n请确认是 i.y.qq.com/v8/playsong.html 分享链接，或提供 songmid。` }
      }

      songmid = String(song.mid || songmid || '')
      const title = clean(song.title || song.name || '(无标题)')
      const subtitle = clean(song.subtitle || '')
      const singers = (song.singer ?? []).map(s => clean(s.name)).filter(Boolean)
      const album = song.album ?? {}
      const albumName = clean(album.name || album.title || '')
      const release = clean(album.time_public || song.time_public || '')
      const duration = fmtDuration(song.interval)

      const lines = [`【QQ音乐】${title}${subtitle ? `（${subtitle}）` : ''}`]
      if (singers.length) lines.push(`歌手：${singers.join(' / ')}`)
      if (albumName) lines.push(`专辑：${albumName}${release ? `（${release}）` : ''}`)
      lines.push(`时长：${duration}`)
      if (songmid) lines.push(`songmid：${songmid}`)
      lines.push(`链接：https://i.y.qq.com/v8/playsong.html?songmid=${encodeURIComponent(songmid)}`)

      const limit = Math.min(Math.max(Number(args.lyrics_limit) || 40, 0), 80)
      if (limit > 0 && songmid) {
        try {
          const ly = await getJson(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&format=json&nobase64=1`, timeoutMs)
          const all = lrcLines(ly?.lyric)
          if (all.length) {
            lines.push('')
            lines.push(`歌词（前 ${Math.min(limit, all.length)} 行）：`)
            lines.push(all.slice(0, limit).join('\n'))
          }
        } catch { /* lyrics optional */ }
      }

      lines.push('')
      lines.push('注：只读取公开元数据/歌词，不下载版权音频，也不绕过付费播放。')
      return { text: lines.join('\n') }
    },
  }

  tools.register(definition)
  console.log(`[qqbot-qqmusic-tool] ${TOOL} 已注册`)
  ctx.logger?.info(`[qqbot-qqmusic-tool] ${TOOL} 已注册`)
}
