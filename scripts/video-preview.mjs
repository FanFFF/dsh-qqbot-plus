#!/usr/bin/env node
/** Render 9 evenly-spaced frames from an HTML animation into a 3x3 contact sheet. */
import fs from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const argv = process.argv.slice(2)
const args = Object.fromEntries(argv.map((v, i, a) => v.startsWith('--') ? [v.slice(2), a[i + 1]] : null).filter(Boolean))
const html = args.html
const out = args.out
const width = Number(args.width) || 1920
const height = Number(args.height) || 1080
const duration = Math.max(1, Math.min(Number(args.duration) || 12, 90))
if (!html || !out) process.exit(2)

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const ffmpeg = process.env.FFMPEG_BIN || '/opt/homebrew/bin/ffmpeg'
let browser
try {
  await fs.mkdir(path.dirname(out), { recursive: true })
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox','--enable-unsafe-swiftshader','--allow-file-access-from-files','--hide-scrollbars','--disable-extensions','--no-first-run',`--window-size=${width},${height}`],
  })
  const page = await browser.newPage()
  await page.setViewport({ width, height, deviceScaleFactor: 1 })
  await page.goto('file://' + path.resolve(html), { waitUntil: 'load', timeout: 20000 })
  await page.waitForFunction(() => !!document.querySelector('canvas'), { timeout: 8000 })
  await page.evaluate(async () => { if (document.fonts?.ready) await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))) }).catch(() => {})
  const hasSeek = await page.evaluate(() => typeof window.__seek === 'function').catch(() => false)
  const dir = out.replace(/\.jpg$/i, '') + '.frames'
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  for (let i = 0; i < 9; i++) {
    const t = (duration * i / 8) * 0.999
    if (hasSeek) {
      await page.evaluate(async (t) => {
        window.__seek(t)
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      }, t)
    } else {
      await new Promise(r => setTimeout(r, Math.min(300, duration * 1000 / 9)))
    }
    const buf = await page.screenshot({ type: 'jpeg', quality: 90, captureBeyondViewport: false })
    await fs.writeFile(path.join(dir, `${String(i).padStart(2, '0')}.jpg`), buf)
  }
  const { spawn } = await import('node:child_process')
  const code = await new Promise((resolve) => {
    const p = spawn(ffmpeg, ['-y','-framerate','1','-i',path.join(dir,'%02d.jpg'),'-vf','scale=640:360,tile=3x3','-frames:v','1',out], { stdio: ['ignore','ignore','pipe'] })
    let err = ''
    p.stderr.on('data', d => { err += String(d) })
    p.on('error', () => resolve(127))
    p.on('close', c => { if (c !== 0) console.error(err.slice(-500)); resolve(c) })
  })
  if (code !== 0) throw new Error('contact sheet failed')
  const st = await fs.stat(out)
  console.log(JSON.stringify({ ok: true, path: out, framesDir: dir, frames: 9, width: 1920, height: 1080, size: st.size }))
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }))
  process.exitCode = 1
} finally { if (browser) await browser.close().catch(() => {}) }
