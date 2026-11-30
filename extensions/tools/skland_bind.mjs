/**
 * skland_bind — 绑定森空岛 content（只写本地文件，不回显 token）
 *
 * 推荐把 /account/info/hg 的 data.content 存成文件，然后：
 *   skland_bind({ file: "/Users/you/skland-token.txt" })
 *
 * 也支持直接传 content，但会出现在工具参数里，不建议在群里用。
 */
import { readFile } from 'node:fs/promises'
import { bindContent } from './skland_checkin.mjs'

function mask(s) {
  const t = String(s ?? '')
  return t.length <= 8 ? '***' : `${t.slice(0, 4)}…${t.slice(-4)}`
}

export default {
  name: 'skland_bind',
  description: '绑定森空岛账号。优先传 file（本地文件路径，文件内容为 /account/info/hg 返回的 data.content）；也可直接传 content。支持多账号：传 name 区分，同名更新，不同名追加。只保存到 ~/.dsh/qqbot-settings/skland.json，不回显完整 token。',
  inputSchema: {
    name: { type: 'string', description: '账号名，例如 帆哥 / NIO / 张叔叔；不传自动用 账号1/账号2。' },
    file: { type: 'string', description: '本地文件路径，内容为 data.content；推荐这种方式。' },
    content: { type: 'string', description: '直接传 content；不推荐在群里使用。' },
  },
  run: async (args) => {
    try {
      let raw = String(args?.content ?? '').trim()
      if (!raw && args?.file) {
        const f = String(args.file).trim()
        if (!f) return { ok: false, msg: 'file 为空。' }
        raw = (await readFile(f, 'utf8')).trim()
      }
      if (!raw) return { ok: false, msg: '需要 file 或 content。推荐先把 data.content 存到本地文件再传 file。' }
      const account = await bindContent(raw, args?.name)
      return {
        ok: true,
        msg: `森空岛账号「${account.name}」绑定成功：userId ${account.userId || '?'}。之后 skland_checkin 会循环签所有已绑定账号。`,
      }
    } catch (err) {
      return { ok: false, msg: `森空岛绑定失败：${err instanceof Error ? err.message : String(err)}` }
    }
  },
}
