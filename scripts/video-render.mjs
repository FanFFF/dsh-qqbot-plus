#!/usr/bin/env node
/**
 * video-render.mjs — render a self-contained HTML canvas animation to MP4.
 *
 * Preferred path: the HTML exposes window.__seek(t) (deterministic frame).
 *   - headless Chrome, N = round(duration*fps) screenshots
 *   - ffmpeg image sequence → H.264 High@4.1, CRF 18, yuv420p, faststart
 *
 * Fallback path: no __seek → canvas.captureStream + MediaRecorder, then ffmpeg.
 *
 * Usage:
 *   node video-render.mjs --html /abs/index.html --out /abs/out.mp4 \
 *     --width 1920 --height 1080 --duration 12 [--audio /abs/voice.mp3]
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const argv = process.argv.slice(2)
const args = Object.fromEntries(argv.map((v, i, a) => v.startsWith('--') ? [v.slice(2), a[i + 1]] : null).filter(Boolean))
const html = args.html
const out = args.out
const width = Number(args.width) || 1920
const height = Number(args.height) || 1080
const duration = Math.max(1, Math.min(Number(args.duration) || 12, 60))
const audio = args.audio || ''
const fps = Math.max(15, Math.min(Number(args.fps) || 30, 60))
const quality = Math.max(60, Math.min(Number(args.quality) || 95, 100))

if (!html || !out) {
  console.error(JSON.stringify({ ok: false, error: 'html and out are required' }))
  process.exit(2)
}

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const bundledFfmpeg = (await import('@ffmpeg-installer/ffmpeg')).default?.path || 'ffmpeg'
let ffmpeg = process.env.FFMPEG_BIN || ''
if (!ffmpeg) {
  try { await fs.access('/opt/homebrew/bin/ffmpeg'); ffmpeg = '/opt/homebrew/bin/ffmpeg' } catch { ffmpeg = bundledFfmpeg }
}
const { spawn } = await import('node:child_process')

function runFfmpeg(args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, timeoutMs)
    p.stderr.on('data', d => { stderr += String(d) })
    p.on('error', () => { clearTimeout(timer); resolve({ code: 127, stderr }) })
    p.on('close', code => { clearTimeout(timer); resolve({ code, stderr }) })
  })
}

async function validateMp4(file) {
  const r = await runFfmpeg(['-v', 'error', '-i', file, '-f', 'null', '-'], 120000)
  if (r.code !== 0) throw new Error(`MP4 解码校验失败: ${r.stderr.slice(-400)}`)
}

async function closeBrowser() {
  if (!browser) return
  try {
    const proc = browser.process?.()
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise(r => setTimeout(r, 3000)),
    ])
    try { proc?.kill('SIGKILL') } catch {}
  } catch { /* ignore */ }
}

const PYTHON = process.env.SKILL_PYTHON || '/Users/yangfan/PythonProject/auto_price/.venv/bin/python'
const QC_SCRIPT = '/Users/yangfan/PythonProject/dsh-qq/workspace-plus/dshqqbot/video-qc.py'

async function runQc(framesDir, fps) {
  if (!framesDir) return null
  const { execFile } = await import('node:child_process')
  return await new Promise((resolve) => {
    execFile(PYTHON, [QC_SCRIPT, framesDir, String(fps)], { timeout: 60000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve({ ok: false, error: err.message }); return }
      try { resolve(JSON.parse(String(stdout).trim())) } catch { resolve(null) }
    })
  })
}

let browser
try {
  await fs.mkdir(path.dirname(out), { recursive: true })
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--allow-file-access-from-files',
      '--autoplay-policy=no-user-gesture-required',
      '--hide-scrollbars',
      '--disable-extensions',
      '--no-first-run',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
    ],
  })
  const page = await browser.newPage()
  await page.setViewport({ width, height, deviceScaleFactor: 1 })
  await page.goto('file://' + path.resolve(html), { waitUntil: 'load', timeout: 20000 })
  await page.waitForFunction(() => !!document.querySelector('canvas'), { timeout: 8000 })
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  }).catch(() => {})

  const hasSeek = await page.evaluate(() => typeof window.__seek === 'function').catch(() => false)
  const fonts = await page.evaluate(() => ({
    pingfang: document.fonts?.check('20px "PingFang SC"') ?? null,
    songti: document.fonts?.check('20px "Songti SC"') ?? null,
  })).catch(() => null)
  let result

  if (hasSeek) {
    const framesDir = out.replace(/\.mp4$/i, '') + '.frames'
    await fs.rm(framesDir, { recursive: true, force: true })
    await fs.mkdir(framesDir, { recursive: true })
    const total = Math.max(1, Math.round(duration * fps))
    const t0 = Date.now()
    for (let i = 0; i < total; i++) {
      const t = i / fps
      await page.evaluate(async (t) => {
        window.__seek(t)
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      }, t)
      const buf = await page.screenshot({ type: 'jpeg', quality, captureBeyondViewport: false })
      await fs.writeFile(path.join(framesDir, `${String(i).padStart(5, '0')}.jpg`), buf)
      if (i % 60 === 0 || i === total - 1) {
        const elapsed = (Date.now() - t0) / 1000
        const eta = elapsed / (i + 1) * (total - i - 1)
        process.stderr.write(`\r帧 ${i + 1}/${total}  ${elapsed.toFixed(1)}s  预计剩余 ${eta.toFixed(0)}s   `)
      }
    }
    process.stderr.write('\n')

    const ffArgs = ['-y', '-framerate', String(fps), '-i', path.join(framesDir, '%05d.jpg')]
    if (audio) ffArgs.push('-i', audio)
    else ffArgs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
    ffArgs.push(
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '18',
      '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', '-g', '60',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-shortest', out,
    )
    const enc = await runFfmpeg(ffArgs, 240000)
    if (enc.code !== 0) throw new Error(`ffmpeg 编码失败: ${enc.stderr.slice(-500)}`)
    await validateMp4(out)
    const st = await fs.stat(out)
    const qc = await runQc(framesDir, fps)
    result = { ok: true, path: out, framesDir, mode: 'frames', frames: total, fps, duration, width, height, size: st.size, fonts, qc }
  } else {
    // Fallback for third-party / older HTML without __seek.
    const rec = await page.evaluate(async ({ duration, fps }) => {
      const canvas = document.querySelector('canvas')
      if (!canvas) throw new Error('canvas not found')
      const stream = canvas.captureStream(fps)
      const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      const mimeType = candidates.find(t => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) || ''
      const r = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 10_000_000 } : undefined)
      const chunks = []
      let done = false
      r.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data) }
      r.onstop = () => { done = true }
      r.start(200)
      await new Promise(res => setTimeout(res, duration * 1000 + 700))
      r.stop()
      while (!done) await new Promise(res => setTimeout(res, 100))
      const blob = new Blob(chunks, { type: r.mimeType || 'video/webm' })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let bin = ''
      const step = 0x8000
      for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, i + step))
      return { b64: btoa(bin), size: bytes.length, mime: r.mimeType || 'video/webm', canvas: [canvas.width, canvas.height] }
    }, { duration, fps })

    const webm = out.replace(/\.mp4$/i, '') + '.webm'
    await fs.writeFile(webm, Buffer.from(rec.b64, 'base64'))
    const ffArgs = ['-y', '-i', webm]
    if (audio) ffArgs.push('-i', audio)
    else ffArgs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
    ffArgs.push(
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-pix_fmt', 'yuv420p', '-profile:v', 'main', '-level', '4.0',
      '-r', '30', '-vsync', 'cfr', '-g', '60',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-video_track_timescale', '90000',
      '-shortest', out,
    )
    const enc = await runFfmpeg(ffArgs, 180000)
    if (enc.code !== 0) {
      console.error(JSON.stringify({ ok: true, path: webm, fallback: 'ffmpeg-failed', code: enc.code }))
      await browser.close().catch(() => {})
      process.exit(0)
    }
    await validateMp4(out)
    const st = await fs.stat(out)
    result = { ok: true, path: out, webm, mode: 'mediarecorder', fps, duration, width: rec.canvas?.[0] || width, height: rec.canvas?.[1] || height, size: st.size }
  }
  console.log(JSON.stringify(result))
  await closeBrowser()
  process.exit(0)
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }))
  await closeBrowser()
  process.exit(1)
}