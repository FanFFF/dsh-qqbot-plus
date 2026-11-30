/**
 * bili_share — 把一条 B站视频发成“图文卡片”：
 *   封面图 + 标题（可点击） + UP主/播放量 + 打开链接
 *
 * 说明：
 *   - QQ 官方群机器人不能发送真正的小程序/Ark 卡片，所以这里用 markdown 图片卡片；
 *   - 图片本身在 QQ markdown 里不保证可点，标题和“在B站打开”是链接；
 *   - 只读 B站公开接口，不下载视频。
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
let buvidCookie = '';

async function ensureBuvid(timeoutMs) {
  if (buvidCookie) return buvidCookie;
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await res.json();
    const b3 = String(j?.data?.b_3 ?? '');
    const b4 = String(j?.data?.b_4 ?? '');
    if (b3) buvidCookie = `buvid3=${b3}${b4 ? `; buvid4=${encodeURIComponent(b4)}` : ''}`;
  } catch { /* no cookie */ }
  return buvidCookie;
}


function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function fmtView(n) {
  const v = Number(n) || 0;
  if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
  return String(v);
}

function bvidOf(raw) {
  const m = String(raw ?? '').match(/BV[0-9A-Za-z]{10,}/);
  return m ? m[0] : '';
}

async function getJson(url, timeoutMs) {
  const cookie = await ensureBuvid(timeoutMs);
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', accept: 'application/json', ...(cookie ? { cookie } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json();
  if (json?.code !== 0) throw new Error(`bilibili code ${json?.code ?? '?'}`)
  return json;
}

async function findVideo(bvid, timeoutMs) {
  // 0) direct view (works with buvid cookie; covers arbitrary search results)
  try {
    const j = await getJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, timeoutMs)
    const d = j?.data
    if (d?.bvid) return {
      title: clean(d.title),
      pic: clean(d.pic).replace(/^http:/, 'https:'),
      owner: clean(d.owner?.name),
      view: d.stat?.view,
      bvid: d.bvid,
    }
  } catch { /* fall back to lists */ }

  // 1) 官方热门
  try {
    const j = await getJson('https://api.bilibili.com/x/web-interface/popular?ps=50&pn=1', timeoutMs)
    const hit = (j?.data?.list ?? []).find(v => String(v.bvid) === bvid)
    if (hit) return {
      title: clean(hit.title),
      pic: clean(hit.pic).replace(/^http:/, 'https:'),
      owner: clean(hit.owner?.name),
      view: hit.stat?.view,
      bvid,
    }
  } catch { /* try ranking */ }

  // 2) 官方排行榜
  try {
    const j = await getJson('https://api.bilibili.com/x/web-interface/ranking?rid=0&day=3', timeoutMs)
    const hit = (j?.data?.list ?? []).find(v => String(v.bvid) === bvid)
    if (hit) return {
      title: clean(hit.title),
      pic: clean(hit.pic).replace(/^http:/, 'https:'),
      owner: clean(hit.author),
      view: hit.play,
      bvid,
    }
  } catch { /* give up */ }

  return null;
}

export default {
  name: 'bili_share',
  description: '把一条 B站视频发成图文卡片（封面 + 可点击标题 + UP主/播放量 + 链接）。当用户让你推荐/分享某个 B站视频，或从热榜里挑一个发给群里时调用。参数传 bvid 或视频链接。不会下载视频。',
  inputSchema: {
    bvid: { type: 'string', description: 'B站 BV 号或视频链接，例如 BV1TgWp6MEHJ 或 https://www.bilibili.com/video/BV1TgWp6MEHJ' },
  },
  run: async (args, env) => {
    const bvid = bvidOf(args?.bvid);
    if (!bvid) return { ok: false, msg: '没识别出 BV 号；请传 BV... 或 B站视频链接。' };
    const timeoutMs = 12000;
    let v;
    try {
      v = await findVideo(bvid, timeoutMs);
    } catch (e) {
      return { ok: false, msg: `B站数据拉取失败：${e instanceof Error ? e.message : String(e)}` };
    }
    if (!v) return { ok: false, msg: `B站热门/排行榜里暂时没找到 ${bvid}；可以换一个视频或稍后再试。` };

    const link = `https://www.bilibili.com/video/${bvid}`;
    const meta = [v.owner ? `UP主：${v.owner}` : '', v.view ? `播放：${fmtView(v.view)}` : ''].filter(Boolean).join(' ｜ ');
    const md = [
      `![#900px #506px](${v.pic})`,
      `### [${v.title}](${link})`,
      meta,
      `[▶ 在 B站打开](${link})`,
    ].filter(Boolean).join('\n\n');

    const caps = env?.caps;
    if (caps?.markdown) {
      const ok = await caps.markdown(md);
      if (ok) return { ok: true, msg: `已发 B站卡片：${v.title}` };
    }

    // 降级：先发封面图，再发文字链接
    if (caps?.image) {
      try {
        await caps.image(v.pic);
        await caps.text(`${v.title}\n${meta}\n${link}`);
        return { ok: true, msg: `已发封面+链接（markdown 不可用）：${v.title}` };
      } catch { /* fallthrough */ }
    }
    return { ok: false, msg: '当前会话没有可用的发送能力（caps.markdown / caps.image 都不可用）。' };
  },
};
