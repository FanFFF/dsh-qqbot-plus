/**
 * qqbot-video-tool — turn a brief/script + style prompt into a rendered MP4.
 *
 * Pipeline: style pack → LLM writes a self-contained canvas HTML → Chrome
 * MediaRecorder captures the canvas → ffmpeg encodes H.264 MP4.
 * Optional Edge TTS narration is muxed into the video.
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, extname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'qqbot-video-tool'
export const inject = ['tools', 'llm']

const PKG_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const SCRIPT_DIR = join(PKG_ROOT, 'scripts')

// 全部可用配置覆盖；默认只依赖包内脚本，不依赖任何本机绝对路径。
let STYLE_ROOT = process.env.QQBOT_VIDEO_STYLE_ROOT || ''
let RENDERER = process.env.QQBOT_VIDEO_RENDERER || join(SCRIPT_DIR, 'video-render.mjs')
let EDGE_TTS = process.env.EDGE_TTS || 'edge-tts'
let PYTHON = process.env.QQBOT_PYTHON || 'python3'
let AUDIO_BED = process.env.QQBOT_VIDEO_AUDIO || join(SCRIPT_DIR, 'video-audio.py')
let AUDIO_MIX = process.env.QQBOT_VIDEO_MIX || join(SCRIPT_DIR, 'mix-audio.mjs')
let BGM_ROOT = process.env.QQBOT_BGM_ROOT || ''
let PREVIEW = process.env.QQBOT_VIDEO_PREVIEW || join(SCRIPT_DIR, 'video-preview.mjs')
let QC = process.env.QQBOT_VIDEO_QC || join(SCRIPT_DIR, 'video-qc.py')

function clean(s) { return String(s ?? '').replace(/\s+/g, ' ').trim() }

function slug(s) {
  return clean(s).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'video'
}

function finishError(finish) {
  const f = finish
  if (!f) return undefined
  if (f.kind === 'error') return f.error ?? f
  if (f.kind === 'aborted') return new Error('aborted')
  return undefined
}

async function walk(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p))
    else if (e.isFile() && extname(e.name).toLowerCase() === '.md') out.push(p)
  }
  return out
}

let styleCache
async function styles() {
  if (styleCache) return styleCache
  if (!STYLE_ROOT) { styleCache = []; return styleCache }
  const files = await walk(STYLE_ROOT)
  styleCache = files.map(file => {
    const base = basename(file, '.md')
    const m = base.match(/^([A-Za-z]\d+)[_\s-]*(.*)$/)
    return { id: m?.[1] || base, name: m?.[2] || base, file, dir: basename(dirname(file)) }
  })
  return styleCache
}

async function findStyle(query) {
  const q = clean(query).toLowerCase()
  if (!q) return null
  const all = await styles()
  const exact = all.find(s => s.id.toLowerCase() === q)
  if (exact) return exact
  const hits = all.filter(s => s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.dir.toLowerCase().includes(q))
  return hits[0] ?? null
}

async function musicTracks() {
  const out = []
  if (!BGM_ROOT) return out
  try {
    for (const e of await readdir(BGM_ROOT, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const dir = join(BGM_ROOT, e.name)
      for (const f of await readdir(dir, { withFileTypes: true })) {
        if (f.isFile() && /\.mp3$/i.test(f.name)) out.push({ name: basename(f.name, '.mp3'), dir: e.name, file: join(dir, f.name) })
      }
    }
  } catch { /* no bgm */ }
  return out
}

async function findMusic(query) {
  const q = clean(query).toLowerCase()
  if (!q) return null
  try {
    const st = await stat(q)
    if (st.isFile()) return q
  } catch { /* not a path */ }
  const all = await musicTracks()
  const exact = all.find(m => m.name.toLowerCase() === q)
  if (exact) return exact.file
  const hits = all.filter(m => m.name.toLowerCase().includes(q) || m.dir.toLowerCase().includes(q))
  return hits[0]?.file ?? null
}

async function styleText(style) {
  if (!style) return ''
  let s = await readFile(style.file, 'utf8')
  // Keep the actual prompt section; fall back to the whole file for short entries.
  const idx = s.indexOf('## 风格提示词')
  if (idx >= 0) s = s.slice(idx + '## 风格提示词'.length)
  return clean(s).slice(0, 5000)
}

function extractHtml(text) {
  const s = String(text ?? '')
  const fence = s.match(/```(?:html)?\s*([\s\S]*?)```/i)
  let html = fence ? fence[1] : s
  const start = html.search(/<!doctype html|<html[\s>]/i)
  if (start > 0) html = html.slice(start)
  const end = html.lastIndexOf('</html>')
  if (end >= 0) html = html.slice(0, end + 7)
  return html.trim()
}

function dims(aspect) {
  if (aspect === '9:16' || aspect === 'vertical' || aspect === '竖屏') return { w: 1080, h: 1920 }
  if (aspect === '1:1' || aspect === 'square' || aspect === '方形') return { w: 1080, h: 1080 }
  return { w: 1920, h: 1080 }
}

function inferCuts(script, duration) {
  const n = Math.min(Math.max(String(script || '').split(/\n+/).filter(Boolean).length, 3), 8)
  return Array.from({ length: n - 1 }, (_, i) => Number(((i + 1) * duration / n).toFixed(2)))
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${err.message}${stderr ? ` | ${String(stderr).slice(-500)}` : ''}`))
        return
      }
      resolve(String(stdout))
    })
  })
}

async function narrate(text, outMp3, timeoutMs) {
  const t = clean(text).slice(0, 600)
  if (!t) return null
  await run(EDGE_TTS, ['--voice', 'zh-CN-XiaoyiNeural', '--rate', '+5%', '--text', t, '--write-media', outMp3], timeoutMs)
  return outMp3
}


function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }

/** Reliable built-in animation used when the model does not return valid canvas HTML. */
function fallbackHtml({ title, script, styleName, duration, w, h }) {
  const raw = String(script || title || '')
    .split(/\n+/).map(x => x.trim()).filter(Boolean)
  const lines = raw.length ? raw : [String(title || '小鲸视频')]
  const cards = lines.slice(0, 8)
  const subtitle = styleName || 'CODE ANIMATION'
  const safe = (s) => JSON.stringify(String(s ?? ''))
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;background:#05060a;overflow:hidden}body{display:flex;align-items:center;justify-content:center}canvas{display:block;max-width:100vw;max-height:100vh}</style>
</head><body><canvas id="c" width="${w}" height="${h}"></canvas>
<script>
'use strict';
const W=${w},H=${h},CX=W/2,CY=H/2,DURATION=${duration};
const c=document.getElementById('c'),x=c.getContext('2d');
const T0=performance.now();
const title=${safe(title || '小鲸视频')};
const cards=${safe(cards)};
const subtitle=${safe(subtitle)};
const rand=(()=>{let a=7;return()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}})();
const dots=Array.from({length:120},()=>({x:rand()*W,y:rand()*H,r:0.5+rand()*2,p:rand()*6.28,s:0.2+rand()*0.8}));
const clamp=(x,a,b)=>x<a?a:x>b?b:x;
const smooth=(a,b,x)=>{const t=clamp((x-a)/(b-a),0,1);return t*t*(3-2*t)};
function fit(text,size,maxW){
  size=Math.max(18,size);
  while(size>18){x.font='700 '+size+'px "PingFang SC","Microsoft YaHei",sans-serif';if(x.measureText(text).width<=maxW)break;size-=2}
  return size;
}
function wrap(text,size,maxW){
  const out=[];let cur='';
  for(const ch of String(text)){
    const t=cur+ch;
    if(x.measureText(t).width>maxW&&cur){out.push(cur);cur=ch}else cur=t;
    if(out.length>4)break;
  }
  if(cur)out.push(cur);
  return out;
}
function render(t){
  x.clearRect(0,0,W,H);
  const bg=x.createLinearGradient(0,0,W,H);
  bg.addColorStop(0,'#05060a');bg.addColorStop(0.55,'#07141c');bg.addColorStop(1,'#120719');
  x.fillStyle=bg;x.fillRect(0,0,W,H);
  // moving grid
  x.save();x.strokeStyle='rgba(0,240,255,0.055)';x.lineWidth=1;
  const off=(t*35)%70;
  for(let i=-70;i<W+70;i+=70){x.beginPath();x.moveTo(i+off,0);x.lineTo(i+off,H);x.stroke()}
  for(let j=0;j<H;j+=70){x.beginPath();x.moveTo(0,j);x.lineTo(W,j);x.stroke()}
  x.restore();
  // particles
  for(const d of dots){const y=(d.y+t*22*d.s)%H;x.beginPath();x.arc(d.x,y,d.r,0,6.283);x.fillStyle='rgba(0,240,255,'+(0.08+0.18*d.s)+')';x.fill()}
  // vignette
  const vg=x.createRadialGradient(CX,CY,Math.min(W,H)*0.2,CX,CY,Math.max(W,H)*0.75);
  vg.addColorStop(0,'rgba(0,0,0,0)');vg.addColorStop(1,'rgba(0,0,0,0.55)');x.fillStyle=vg;x.fillRect(0,0,W,H);
  x.textAlign='center';x.textBaseline='middle';
  // top label
  x.save();x.globalAlpha=0.65*smooth(0,0.8,t);x.fillStyle='#00f0ff';x.font='600 '+Math.round(H*0.026)+'px "PingFang SC",sans-serif';x.fillText(subtitle,CX,H*0.105);x.restore();
  // title
  const ta=smooth(0.2,1.0,t)*(1-smooth(DURATION-1.0,DURATION,t));
  x.save();x.globalAlpha=ta;x.shadowColor='#00f0ff';x.shadowBlur=28;
  let size=fit(title,Math.round(H*0.1),W*0.82);x.font='800 '+size+'px "PingFang SC","Microsoft YaHei",sans-serif';x.fillStyle='#e9feff';x.fillText(title,CX,H*0.24);
  x.restore();
  // cards / lines
  const start=1.3,end=DURATION-1.0;
  for(let i=0;i<cards.length;i++){
    const a0=start+(end-start)*(i/cards.length);
    const a1=start+(end-start)*((i+1)/cards.length);
    const local=(t-a0)/(a1-a0);
    if(local<0||local>1)continue;
    const alpha=Math.min(1,local*6)*Math.min(1,(1-local)*6);
    const slide=(1-smooth(0,0.35,local))*40;
    x.save();x.globalAlpha=alpha;
    const y=H*(0.40+0.075*i)+slide;
    x.font='600 '+Math.round(H*0.020)+'px "PingFang SC",sans-serif';x.fillStyle='#00f0ff';x.textAlign='left';x.fillText(String(i+1).padStart(2,'0'),W*0.10,y);
    x.textAlign='center';
    const lines=wrap(cards[i],Math.round(H*0.043),W*0.76);size=fit(cards[i],Math.round(H*0.043),W*0.76);x.font='700 '+size+'px "PingFang SC","Microsoft YaHei",sans-serif';x.fillStyle='#f2fbff';
    lines.forEach((ln,k)=>x.fillText(ln,CX,y+k*size*1.25));
    x.restore();
  }
  // progress
  const p=clamp(t/DURATION,0,1);
  x.fillStyle='rgba(255,255,255,0.12)';x.fillRect(W*0.10,H*0.905,W*0.80,4);
  x.fillStyle='#00f0ff';x.fillRect(W*0.10,H*0.905,W*0.80*p,4);
  x.save();x.globalAlpha=0.55;x.fillStyle='#8ff';x.textAlign='left';x.font='500 '+Math.round(H*0.018)+'px monospace';x.fillText('CODE ANIMATION / '+String(Math.floor(t)).padStart(2,'0')+'s',W*0.10,H*0.945);x.restore();
  // fade in/out
  const fade=Math.max(1-smooth(0,0.5,t),smooth(DURATION-0.8,DURATION,t));
  if(fade>0){x.fillStyle='rgba(0,0,0,'+fade+')';x.fillRect(0,0,W,H)}
}
window.__fixedT=null;
window.__seek=function(t){const v=((t%DURATION)+DURATION)%DURATION;window.__fixedT=v;render(v);return v};
function draw(){const t=window.__fixedT!==null?window.__fixedT:((performance.now()-T0)/1000)%DURATION;render(t);requestAnimationFrame(draw)}
requestAnimationFrame(draw);
</script></body></html>`
}


async function critiquePreview(llm, attachments, vision, imagePath, signal) {
  if (!attachments?.saveImage) return ''
  const buf = await readFile(imagePath)
  if (buf.length > 12 * 1024 * 1024) return ''
  const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType: 'image/jpeg', name: 'video-preview.jpg' })
  const prompt = `这是一个竖屏/横屏视频的 9 帧拼图预览，按 3x3 从左到右、从上到下是时间顺序。请检查：
1. 是否有文字互相重叠、越界、被裁切；
2. 是否有明显空白帧、布局崩坏、内容全挤在一起；
3. 9 帧是否像同一支片子的连续分镜。
如果整体可用，只输出 PASS。否则只列 1-3 条最严重的问题，每条一行，不要客套。`
  const message = createUserMessage({
    content: [{ type: 'image', attachment: ref }, { type: 'text', text: prompt }],
    source: { kind: 'plugin', plugin: 'qqbot-video-tool' },
  })
  const assembler = new BlockAssembler()
  for await (const chunk of llm.stream({ provider: vision.provider, model: vision.model, messages: [message], maxTokens: 300, signal })) {
    assembler.push(chunk)
  }
  const err = finishError(assembler.finish)
  if (err) throw err
  return assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join(' ').trim()
}

export function apply(ctx, config = {}) {
  const tools = ctx.get('tools')
  const llm = ctx.get('llm')
  if (!tools?.register || !llm) {
    ctx.logger?.warn('[qqbot-video-tool] tools/llm 不可用，工具未注册')
    return
  }
  const cfg = {
    provider: String(config.provider ?? 'zhipu'),
    model: String(config.model ?? 'aliyun/deepseek-v4.1-flash-1017'),
    maxTokens: Number(config.maxTokens ?? 16000),
    timeoutMs: Number(config.timeoutMs ?? 240000),
    outDir: String(config.outDir ?? join(homedir(), '.dsh', 'qqbot-settings', 'videos')),
    visionProvider: String(config.visionProvider ?? 'zhipu'),
    visionModel: String(config.visionModel ?? 'aliyun/qwen3-vl-plus'),
    styleRoot: config.styleRoot === undefined ? STYLE_ROOT : String(config.styleRoot),
    bgmRoot: config.bgmRoot === undefined ? BGM_ROOT : String(config.bgmRoot),
    renderer: String(config.renderer ?? RENDERER),
    preview: String(config.preview ?? PREVIEW),
    python: String(config.python ?? PYTHON),
    edgeTts: String(config.edgeTts ?? EDGE_TTS),
    audioBed: String(config.audioBed ?? AUDIO_BED),
    audioMix: String(config.audioMix ?? AUDIO_MIX),
    qc: String(config.qc ?? QC),
  }
  STYLE_ROOT = cfg.styleRoot
  BGM_ROOT = cfg.bgmRoot
  RENDERER = cfg.renderer
  PREVIEW = cfg.preview
  PYTHON = cfg.python
  EDGE_TTS = cfg.edgeTts
  AUDIO_BED = cfg.audioBed
  AUDIO_MIX = cfg.audioMix
  QC = cfg.qc
  const attachments = ctx.get('attachments')

  async function qcFrames(framesDir, fps = 30) {
    if (!framesDir) return null
    try {
      const out = await run(PYTHON, [QC, framesDir, String(fps)], 60000)
      return JSON.parse(String(out).trim())
    } catch { return null }
  }

  const listTool = {
    name: 'video_styles',
    description: 'Search the local 341-style code-animation prompt pack by ID/name/category. Use before make_video when the user names a visual style. Returns style IDs and names; pass the chosen ID to make_video.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'e.g. 赛博朋克, 水墨, 粒子, 漫画, B3, Z2, M1; empty = list categories.' },
        limit: { type: 'integer', description: 'Max results (default 10).' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute(args) {
      const q = clean(args.query).toLowerCase()
      const all = await styles()
      if (!q) {
        const byDir = {}
        for (const s of all) byDir[s.dir] = (byDir[s.dir] || 0) + 1
        return { text: `【代码动画风格】共 ${all.length} 种\n` + Object.entries(byDir).map(([d, n]) => `- ${d}: ${n}`).join('\n') + '\n\n想看某类就传 query，例如 赛博朋克 / 水墨 / 粒子 / 漫画。' }
      }
      const hits = all.filter(s => [s.id, s.name, s.dir].join(' ').toLowerCase().includes(q)).slice(0, Math.min(Math.max(Number(args.limit) || 10, 1), 30))
      if (!hits.length) return { text: `没有找到匹配「${args.query}」的风格。` }
      return { text: `【代码动画风格】匹配「${args.query}」\n` + hits.map(s => `- ${s.id} ｜ ${s.name} ｜ ${s.dir}`).join('\n') + '\n\n把 ID 传给 make_video(style=...)。' }
    },
  }

  const bgmTool = {
    name: 'bgm_list',
    description: 'List the local royalty-free BGM pack (cinematic/tech/ambient/funny). Use this before make_video when the user asks for music/BGM; then pass music name to make_video. Never use copyrighted trending songs.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Optional filter, e.g. 赛博/史诗/搞笑'} }, additionalProperties: false },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute(args) {
      const q = clean(args.query).toLowerCase()
      const all = await musicTracks()
      const alias = /赛博|科技|数码|电子|cyber|tech/.test(q) ? 'tech'
        : /史诗|电影|预告|大片|cinematic|epic/.test(q) ? 'cinematic'
        : /环境|情绪|空|ambient|sad/.test(q) ? 'ambient'
        : /搞笑|整活|meme|funny|欢快/.test(q) ? 'funny' : ''
      const hits = alias ? all.filter(m => m.dir === alias) : q ? all.filter(m => [m.name, m.dir].join(' ').toLowerCase().includes(q)) : all
      if (!hits.length) return { text: q ? `没有匹配「${args.query}」的 BGM。` : 'BGM 目录为空。' }
      const by = {}
      for (const m of hits) (by[m.dir] ??= []).push(m.name)
      return { text: '【本地 BGM】\n' + Object.entries(by).map(([d, names]) => `## ${d}\n` + names.map(n => `- ${n}`).join('\n')).join('\n') + '\n\n把名字传给 make_video(music="...")。' }
    },
  }

  const planTool = {
    name: 'video_plan',
    description: 'Plan a data/story video before writing code: turns a brief + optional data into a strict chapter-by-chapter storyboard JSON (time windows, data, visuals, cuts, palette, audio). Use this for complex videos (30-90s) before make_video; then pass the returned JSON as make_video(spec=...).',
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'What the video should cover.' },
        duration: { type: 'integer', description: 'Seconds, 6-90 (default 30).' },
        data: { type: 'object', description: 'Optional structured data. Do not invent numbers.' },
        data_file: { type: 'string', description: 'Optional JSON data file.' },
      },
      required: ['brief'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute(args, exec) {
      const brief = clean(args.brief)
      if (!brief) throw new Error('video_plan: brief 不能为空')
      const duration = Math.min(Math.max(Number(args.duration) || 30, 6), 90)
      let dataObj = args.data
      if (!dataObj && args.data_file) dataObj = JSON.parse(await readFile(String(args.data_file), 'utf8'))
      const prompt = `你是数据视频导演。为下面需求设计一条 ${duration} 秒、1920x1080、30fps 的视频。只输出严格 JSON，不要 markdown，不要解释。

需求：
${brief}
${dataObj ? `\n数据（必须原样使用，不许编造）：\n${JSON.stringify(dataObj, null, 2)}\n` : ''}

JSON 结构：
{
  "title": "...",
  "duration": ${duration},
  "chapters": [
    {"start": 0, "end": 5.5, "title": "...", "content": "...", "data": ["关键数字/短句"], "visual": "画面/图表/排版"}
  ],
  "cuts": [0, 5.5, 12],
  "palette": ["#06080D", "#EDE7DA", "#5FD3C4", "#E8B44A"],
  "audio": {"bpm": 120, "style": "...", "impacts": [12, 19, 27]}
}

要求：
- 章节覆盖需求里的所有方面，时间窗连续，切点是 0.5 秒整数倍；
- 每章必须有具体数据/短句，不能只写“介绍”；
- 图表章要写清楚图表类型和基准；
- 总时长严格 ${duration} 秒。`
      const assembler = new BlockAssembler()
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(cfg.timeoutMs)])
      const message = createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'plugin', plugin: 'qqbot-video-tool' } })
      for await (const chunk of llm.stream({ provider: cfg.provider, model: cfg.model, messages: [message], maxTokens: 6000, signal })) assembler.push(chunk)
      const terminalError = finishError(assembler.finish)
      if (terminalError) throw terminalError
      const text = assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join('\n')
      const m = text.match(/\{[\s\S]*\}/)
      if (!m) throw new Error('video_plan: 模型没有返回 JSON')
      let plan
      try { plan = JSON.parse(m[0]) } catch (e) { throw new Error(`video_plan: JSON 解析失败: ${e.message}`) }
      if (!Array.isArray(plan.chapters) || !plan.chapters.length) throw new Error('video_plan: chapters 为空')
      return { text: JSON.stringify(plan, null, 2) }
    },
  }

  const previewTool = {
    name: 'video_preview',
    description: 'Render 9 evenly-spaced frames from a generated HTML animation into a 3x3 contact sheet. Use after make_video/video_plan and before sending a long video; send the returned JPG to the group for approval, then send the MP4.',
    parameters: {
      type: 'object',
      properties: {
        html: { type: 'string', description: 'Absolute path to the generated index.html (make_video returns it).' },
        duration: { type: 'integer', description: 'Video duration in seconds (default 12).' },
      },
      required: ['html'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { path: { type: 'string' }, frames: { type: 'integer' }, framesDir: { type: 'string' } }, required: ['path'], additionalProperties: false }, render: (_a, v) => [{ type: 'text', text: `预览拼图：${v.path}\n用 send_media({kind:"image", source:${JSON.stringify(v.path)}}) 发到群里确认。` }] },
    async execute(args) {
      const htmlPath = String(args.html || '').trim()
      if (!htmlPath) throw new Error('video_preview: html 不能为空')
      const duration = Math.min(Math.max(Number(args.duration) || 12, 2), 90)
      const out = join(cfg.outDir, `${Date.now()}-preview.jpg`)
      const stdout = await run('node', [PREVIEW, '--html', htmlPath, '--out', out, '--duration', String(duration)], 120000)
      const line = stdout.trim().split('\n').pop()
      const info = JSON.parse(line)
      if (!info?.ok) throw new Error(`video_preview: ${info?.error || 'failed'}`)
      return { path: String(info.path), frames: 9, framesDir: String(info.framesDir || '') }
    },
  }

  const makeTool = {
    name: 'make_video',
    description: 'Generate a short code-animation video from a brief or script, optionally using one of the local 341 style prompts, render it to MP4, and return the absolute path. Then send it with send_media({kind:"video", source:<path>}). For factual topics, research and write the script BEFORE calling this; for a specific look, call video_styles first and pass style id. The renderer captures a real browser canvas for `duration` seconds; keep 6-90s; pass spec for a detailed director brief.',
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'What the video should say/show. Required unless spec/script/html is provided.' },
        script: { type: 'string', description: 'Optional finalized narration/copy. If provided, it is used as the content and optional voiceover.' },
        spec: { type: 'string', description: 'Optional full director brief (structure, data, palette, chart rules, self-check). Passed verbatim; use this when the user provides a detailed plan.' },
        data: { type: 'object', description: 'Optional structured data (JSON) to include in the director prompt; do not invent numbers.' },
        spec_file: { type: 'string', description: 'Optional local path to a full director brief (UTF-8). Use this for long specs that are awkward to paste into QQ.' },
        data_file: { type: 'string', description: 'Optional local path to a JSON data file.' },
        style: { type: 'string', description: 'Style ID from video_styles (e.g. B3, Z2, M1) or a style name. Optional.' },
        duration: { type: 'integer', description: 'Seconds, 6-90 (default 12); 60s is supported.' },
        aspect: { type: 'string', enum: ['16:9', '9:16', '1:1'], description: 'Default 16:9.' },
        voice: { type: 'boolean', description: 'Add Edge TTS narration from script/brief. Default false.' },
        audio: { type: 'string', enum: ['bed', 'voice', 'both', 'none'], description: 'Audio: bed=synthetic ambient bed (default), voice=TTS only, both=bed+TTS, none=silent.' },
        cuts: { type: 'array', items: { type: 'number' }, description: 'Optional cut points in seconds for scene impacts/audio. Defaults to evenly spaced script paragraphs.' },
        music: { type: 'string', description: 'Optional local BGM name/path from bgm_list, e.g. Silent_Descent / Digital_Clouds / Monkeys_Spinning_Monkeys. Replaces the synthetic bed.' },
        html: { type: 'string', description: 'Optional complete HTML animation to render directly, skipping LLM generation.' },
        html_path: { type: 'string', description: 'Optional path to a generated index.html; skip LLM and render this file.' },
        prepare_only: { type: 'boolean', description: 'Only generate/write the HTML and return its path; do not render audio/MP4. Use with video_preview for self-review.' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { path: { type: 'string' }, html: { type: 'string' }, style: { type: 'string' }, duration: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' }, qc: { type: 'object', additionalProperties: true } },
        required: ['path', 'html'], additionalProperties: false,
      },
      render: (_a, v) => {
        const q = v.qc
        const note = q?.ok ? `\n质检：${q.frames} 帧，黑屏 ${q.blackSec ?? 0}s，低变化 ${q.freezeSec ?? 0}s` : ''
        return [{ type: 'text', text: `视频已生成：${v.path}\n时长 ${v.duration}s，${v.width}×${v.height}${v.style ? `，风格 ${v.style}` : ''}${note}\n用 send_media({kind:"video", source:${JSON.stringify(v.path)}}) 发到群里。` }]
      },
    },
    async execute(args, exec) {
      const brief = clean(args.brief)
      const script = clean(args.script)
      let spec = String(args.spec ?? '').trim()
      if (!spec && args.spec_file) {
        try { spec = (await readFile(String(args.spec_file), 'utf8')).trim() } catch (e) { throw new Error(`读取 spec_file 失败: ${e.message}`) }
      }
      let dataObj = args.data
      if (!dataObj && args.data_file) {
        try { dataObj = JSON.parse(await readFile(String(args.data_file), 'utf8')) } catch (e) { throw new Error(`读取 data_file 失败: ${e.message}`) }
      }
      const dataText = dataObj ? JSON.stringify(dataObj, null, 2) : ''
      if (!brief && !script && !spec && !args.html && !args.html_path) throw new Error('make_video: 需要 brief、script、spec、html 或 html_path')
      const duration = Math.min(Math.max(Number(args.duration) || 12, 6), 90)
      const { w, h } = dims(args.aspect)
      const style = args.style ? await findStyle(args.style) : null
      const cuts = Array.isArray(args.cuts) && args.cuts.length
        ? args.cuts.map(Number).filter(n => Number.isFinite(n) && n > 0 && n < duration).sort((a, b) => a - b)
        : inferCuts(script || spec || brief, duration)
      const audioMode = ['bed', 'voice', 'both', 'none'].includes(args.audio)
        ? args.audio
        : (args.voice ? 'both' : 'bed')
      const musicPath = args.music ? await findMusic(args.music) : null
      if (args.music && !musicPath) ctx.logger?.warn?.(`[qqbot-video-tool] 没找到 BGM: ${args.music}`)
      const stylePrompt = await styleText(style)
      const dir = join(cfg.outDir, `${Date.now()}-${slug(style?.id || spec || brief).slice(0, 20)}`)
      await mkdir(dir, { recursive: true })
      const htmlPath = join(dir, 'index.html')
      let html = String(args.html ?? '').trim()
      if (!html && args.html_path) {
        try { html = (await readFile(String(args.html_path), 'utf8')).trim() } catch (e) { throw new Error(`读取 html_path 失败: ${e.message}`) }
      }
      let generated = false
      let rawText = ''

      if (!html) {
        const content = spec || script || brief
        const prompt = `你是一位顶级前端动效工程师。请写一个完整的、可直接运行的 index.html，用原生 HTML + Canvas 2D（不要外部库、字体文件、图片、视频或网络请求），做一段 ${duration} 秒的动画。

【内容】
${content}
${dataText ? `
【数据（必须原样使用，不许编造）】
${dataText}
` : ''}

【风格】
${stylePrompt || '干净、现代、有电影感；用克制的配色和清晰的排版。'}

【分镜切点】
${cuts.join(', ')} 秒。请用这些时间点做场景切换/转场/冲击，不要所有内容平均铺开。

【硬性要求】
0. 如果上面的内容是一份详细的导演稿，请严格按它的章节/数据/图表/配色/自检执行，不要简化、不要漏章节、不要改数字。
1. 只输出一个 \`\`\`html 代码块，不要解释，不要省略号，不要写“其余同上”。
2. canvas 固定 ${w}×${h}；CSS 等比缩放居中，空白处黑边。
3. 动画时长严格 ${duration} 秒，页面加载后自动播放并循环；不要依赖点击。
4. 所有随机数必须用固定种子，同一秒的画面可复现；不要在 draw 里保存上一帧状态。
5. 画面以时间为纯函数；用 requestAnimationFrame 驱动。
6. 文字必须清晰可读；如果内容有标题/关键句，用它们做排版，不要只放抽象粒子。
7. 不要用 DOM 做逐帧动画；不要引入外部资源。
8. 输出完整可运行代码，确保有 <canvas> 和 <script>。
9. 必须暴露 window.__seek(t)：停止自动播放，按 t 秒画一帧并返回；必须暴露 window.__duration = ${duration}。渲染器会逐帧调用 __seek。
10. 所有随机数必须固定种子；同一个 t 必须永远画出同一帧。`
        const assembler = new BlockAssembler()
        const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(cfg.timeoutMs)])
        const message = createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'plugin', plugin: 'qqbot-video-tool' } })
        for await (const chunk of llm.stream({ provider: cfg.provider, model: cfg.model, messages: [message], maxTokens: cfg.maxTokens, signal })) {
          assembler.push(chunk)
        }
        const terminalError = finishError(assembler.finish)
        if (terminalError) throw terminalError
        const text = assembler.blocks().filter(b => b.type === 'text').map(b => b.text).join('\n')
        rawText = text
        generated = true
        await writeFile(join(dir, 'raw.txt'), text, 'utf8').catch(() => {})
        html = extractHtml(text)
      }

      const runnable = /<canvas[\s>]/i.test(html) && /<script[\s>]/i.test(html)
      const deterministic = /window\.__seek\s*=|function\s+__seek\s*\(/.test(html)
      if (!runnable || (generated && !deterministic)) {
        if (!generated) throw new Error('make_video: 传入的 html 里没有可运行的 <canvas> / <script>')
        const first = (script || spec || brief || '小鲸视频').split(/\n/).find(Boolean) || '小鲸视频'
        const title = clean(first).slice(0, 28)
        ctx.logger?.warn?.(`[qqbot-video-tool] LLM HTML 不合格 (chars=${rawText.length}, runnable=${runnable}, seek=${deterministic})，使用内置模板`)
        html = fallbackHtml({ title, script: script || spec || brief, styleName: style ? `${style.id} ${style.name}` : '', duration, w, h })
      }
      await writeFile(htmlPath, html, 'utf8')

      if (args.prepare_only === true) {
        return {
          path: htmlPath,
          html: htmlPath,
          style: style ? `${style.id} ${style.name}` : 'default',
          duration,
          width: w,
          height: h,
        }
      }

      let audio = ''
      try {
        let bed = ''
        let voice = ''
        if (musicPath) {
          bed = musicPath
        } else if (audioMode === 'bed' || audioMode === 'both') {
          bed = join(dir, 'bed.wav')
          await run(PYTHON, [AUDIO_BED, String(duration), JSON.stringify(cuts), bed], 60000)
        }
        if (audioMode === 'voice' || audioMode === 'both' || args.voice) {
          voice = join(dir, 'voice.mp3')
          await narrate(script || spec || brief, voice, 60000)
        }
        if (bed && voice) {
          audio = join(dir, 'audio.m4a')
          await run('node', [AUDIO_MIX, '--bed', bed, '--voice', voice, '--out', audio, '--bed-volume', musicPath ? '0.32' : '0.55'], 60000)
        } else {
          audio = bed || voice || ''
        }
      } catch (e) {
        ctx.logger?.warn?.(`[qqbot-video-tool] 音频生成失败，视频静音: ${e instanceof Error ? e.message : String(e)}`)
        audio = ''
      }

      const out = join(dir, 'video.mp4')
      const stdout = await run('node', [RENDERER, '--html', htmlPath, '--out', out, '--width', String(w), '--height', String(h), '--duration', String(duration), ...(audio ? ['--audio', audio] : [])], 600000)
      const lines = stdout.trim().split('\n')
      let info
      try { info = JSON.parse(lines[lines.length - 1]) } catch { throw new Error(`make_video: 渲染器返回异常：${stdout.slice(-500)}`) }
      if (!info?.ok) throw new Error(`make_video: 渲染失败：${info?.error || 'unknown'}`)
      return {
        path: String(info.path),
        html: htmlPath,
        style: style ? `${style.id} ${style.name}` : 'default',
        duration,
        width: Number(info.width) || w,
        height: Number(info.height) || h,
        qc: info.qc ?? null,
      }
    },
  }

  const agentTool = {
    name: 'video_agent',
    description: 'One-shot agentic video pipeline for complex 30-90s videos: video_plan → prepare HTML → 9-frame preview → self-review (QC + vision) → repair once → final render. No human preview/approval. Use this instead of calling make_video directly for multi-chapter/data videos.',
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'What the video should cover.' },
        spec: { type: 'string', description: 'Optional full director brief.' },
        data: { type: 'object', description: 'Optional structured data; never invent numbers.' },
        duration: { type: 'integer', description: 'Seconds 6-90 (default 30).' },
        style: { type: 'string', description: 'Optional style ID.' },
        music: { type: 'string', description: 'Optional BGM name/path from bgm_list.' },
        audio: { type: 'string', enum: ['bed', 'voice', 'both', 'none'], description: 'Audio mode.' },
        voice: { type: 'boolean', description: 'Add TTS narration.' },
      },
      required: ['brief'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { path: { type: 'string' }, html: { type: 'string' }, duration: { type: 'integer' }, qc: { type: 'object', additionalProperties: true } }, required: ['path', 'html'], additionalProperties: false }, render: (_a, v) => [{ type: 'text', text: `成片：${v.path}\nQC：${JSON.stringify(v.qc ?? {})}\n用 send_media({kind:"video", source:${JSON.stringify(v.path)}}) 发到群里。` }] },
    async execute(args, exec) {
      const brief = clean(args.brief)
      if (!brief) throw new Error('video_agent: brief 不能为空')
      const duration = Math.min(Math.max(Number(args.duration) || 30, 6), 90)
      let spec = String(args.spec ?? '').trim()
      if (!spec) {
        const plan = await planTool.execute({ brief, duration, data: args.data }, exec)
        spec = plan.text
      }
      const prepArgs = { brief, spec, duration, style: args.style, audio: 'none', prepare_only: true }
      let prep = await makeTool.execute(prepArgs, exec)
      let preview = await previewTool.execute({ html: prep.html, duration }, exec)
      let qc = await qcFrames(preview.framesDir, 30)
      const issues = []
      if (qc?.blackSec > 0.2) issues.push(`预览有黑屏段 ${qc.blackSec}s`)
      if (qc?.freezeSec > 1.5) issues.push(`预览有低变化/卡帧 ${qc.freezeSec}s`)
      try {
        const critique = await critiquePreview(llm, attachments, cfg, preview.path, exec.signal)
        if (critique && !/^\s*PASS\s*$/i.test(critique) && !/^PASS\b/i.test(critique)) {
          for (const line of critique.split(/\n+/).map(x => x.trim()).filter(Boolean).slice(0, 3)) issues.push(`视觉审查：${line}`)
        }
      } catch { /* vision optional */ }
      if (issues.length) {
        spec += `\n\n【上一版预览的问题，必须修掉】\n- ${issues.join('\n- ')}\n`
        prep = await makeTool.execute({ ...prepArgs, spec }, exec)
        preview = await previewTool.execute({ html: prep.html, duration }, exec)
        qc = await qcFrames(preview.framesDir, 30)
      }
      const final = await makeTool.execute({
        brief, html_path: prep.html, duration, music: args.music,
        audio: args.audio ?? (args.voice ? 'both' : 'bed'),
        voice: args.voice,
      }, exec)
      return { path: final.path, html: final.html, duration, qc: final.qc ?? qc }
    },
  }

  tools.register(listTool)
  tools.register(bgmTool)
  tools.register(planTool)
  tools.register(previewTool)
  tools.register(makeTool)
  tools.register(agentTool)
  console.log(`[qqbot-video-tool] video_styles / bgm_list / video_plan / video_preview / make_video / video_agent 已注册 (${cfg.model})`)
  ctx.logger?.info('[qqbot-video-tool] video_styles / make_video 已注册')
}
