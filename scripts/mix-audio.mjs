#!/usr/bin/env node
/** Mix bed + optional voice into one AAC file. */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

const args = Object.fromEntries(process.argv.slice(2).map((v, i, a) => v.startsWith('--') ? [v.slice(2), a[i + 1]] : null).filter(Boolean))
const bed = args.bed || ''
const voice = args.voice || ''
const out = args.out
const bedVolume = Number(args['bed-volume'] || 0.55)
if (!out) process.exit(2)
let ffmpeg = process.env.FFMPEG_BIN || ''
if (!ffmpeg) {
  try { await fs.access('/opt/homebrew/bin/ffmpeg'); ffmpeg = '/opt/homebrew/bin/ffmpeg' } catch { ffmpeg = (await import('@ffmpeg-installer/ffmpeg')).default?.path || 'ffmpeg' }
}
await fs.mkdir(path.dirname(out), { recursive: true })

const inputs = []
if (bed) inputs.push('-i', bed)
if (voice) inputs.push('-i', voice)
if (!inputs.length) process.exit(2)

const ffArgs = ['-y', ...inputs]
if (bed && voice) {
  ffArgs.push('-filter_complex', `[0:a]volume=${bedVolume}[bed];[1:a]volume=1.0[voice];[bed][voice]amix=inputs=2:duration=longest:dropout_transition=2[a]`, '-map', '[a]')
} else {
  ffArgs.push('-map', '0:a:0')
}
ffArgs.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', out)
const code = await new Promise((resolve) => {
  const p = spawn(ffmpeg, ffArgs, { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  p.stderr.on('data', d => { err += String(d) })
  p.on('error', () => resolve(127))
  p.on('close', c => { if (c !== 0) console.error(err.slice(-500)); resolve(c) })
})
process.exit(code === 0 ? 0 : 1)
