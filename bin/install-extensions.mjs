#!/usr/bin/env node
/**
 * Install the QQ bot extension files shipped with this package into a
 * `{dataRoot}/.qqbot-extensions` directory.
 *
 * Usage:
 *   npx @yangfan1998/dsh-qqbot-plus-ext --data-root /path/to/dshqqbot
 *   QQBOT_DATA_ROOT=/path/to/dshqqbot dsh-qqbot-plus-ext
 *
 * Existing files are skipped unless --force is passed.
 */
import { cp, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? undefined : (args[i + 1] || '')
}
const force = args.includes('--force')
const dataRoot = resolve(flag('data-root') || process.env.QQBOT_DATA_ROOT || '')
if (!flag('data-root') && !process.env.QQBOT_DATA_ROOT) {
  console.error('缺少 --data-root（或 QQBOT_DATA_ROOT）。')
  console.error('例：npx @yangfan1998/dsh-qqbot-plus-ext --data-root ~/path/to/dshqqbot')
  process.exit(2)
}

const srcRoot = join(PKG_ROOT, 'extensions')
const dstRoot = join(dataRoot, '.qqbot-extensions')

async function exists(p) {
  try { await stat(p); return true } catch { return false }
}

async function copyDir(name) {
  const src = join(srcRoot, name)
  const dst = join(dstRoot, name)
  await mkdir(dst, { recursive: true })
  let copied = 0
  let skipped = 0
  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    if (!force && await exists(to)) { skipped += 1; continue }
    await cp(from, to)
    copied += 1
  }
  console.log(`[${name}] copied=${copied} skipped=${skipped}${force ? ' (force)' : ''}`)
}

await copyDir('inbound')
await copyDir('outbound')
await copyDir('tools')

// skland_checkin 依赖 skland-kit。扩展文件在 dataRoot 下，Node 不会向上找到
// profile 的 node_modules；把解析到的绝对路径写进 tools/skland-kit-path.txt，
// 由扩展在运行时动态 import。
try {
  const entry = fileURLToPath(import.meta.resolve('skland-kit'))
  await writeFile(join(dstRoot, 'tools', 'skland-kit-path.txt'), entry + '\n', { mode: 0o644 })
  console.log(`[skland-kit] entry: ${entry}`)
} catch (error) {
  console.warn(`[skland-kit] 未能解析：${String(error?.message ?? error)}`)
  console.warn('  森空岛签到需要 profile 里已安装 skland-kit（本包已声明依赖）。')
}

console.log(`\n扩展已安装到：${dstRoot}`)
console.log('如果 QQ 插件正在运行，发 /tools-reload 或重启宿主让新工具生效。')
