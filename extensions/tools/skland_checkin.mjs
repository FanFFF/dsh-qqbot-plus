/**
 * skland_checkin — 森空岛（明日方舟 / 终末地）每日签到
 *
 * 凭证来源：
 *   登录 https://www.skland.com/ 后打开 https://web-api.skland.com/account/info/hg
 *   把返回 JSON 的 data.content 存到本地文件，或直接作为 token 传入。
 *
 * 安全：
 *   - 凭证只写 ~/.dsh/qqbot-settings/skland.json（chmod 600）；
 *   - 不在聊天里回显 token；
 *   - 只读/写入自己的账号，不做验证码绕过、不批量刷号。
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
async function loadSklandKit() {
  try { return await import('skland-kit') } catch { /* fall through */ }
  try {
    const entry = (await readFile(join(HERE, 'skland-kit-path.txt'), 'utf8')).trim()
    if (entry) return await import(pathToFileURL(entry).href)
  } catch { /* fall through */ }
  throw new Error('skland-kit 未安装：请重新运行本包的扩展安装器，或在 dataRoot 安装 skland-kit')
}
const { createClient, STORAGE_CREDENTIAL_KEY, STORAGE_DID_KEY, STORAGE_OAUTH_TOKEN_KEY, STORAGE_USER_ID_KEY } = await loadSklandKit()

const SETTINGS_DIR = process.env.QQBOT_SETTINGS_DIR || join(homedir(), '.dsh', 'qqbot-settings')
const STATE_FILE = join(SETTINGS_DIR, 'skland.json')
const TIMEOUT_MS = 30000

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function mask(s) {
  const t = String(s ?? '')
  return t.length <= 8 ? '***' : `${t.slice(0, 4)}…${t.slice(-4)}`
}

function todayKey(ts = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ts))
}

async function loadState() {
  let raw
  try {
    raw = JSON.parse(await readFile(STATE_FILE, 'utf8'))
  } catch {
    return { accounts: [] }
  }
  if (Array.isArray(raw?.accounts)) return { accounts: raw.accounts }
  // 旧版单账号格式：迁移成 accounts[0]
  if (raw && (raw.cred || raw.token || raw.content)) {
    return { accounts: [{ name: raw.name || '账号1', ...raw }] }
  }
  return { accounts: [] }
}

async function saveState(state) {
  await mkdir(SETTINGS_DIR, { recursive: true, mode: 0o700 })
  const out = { accounts: state.accounts ?? [] }
  await writeFile(STATE_FILE, JSON.stringify(out, null, 2), { mode: 0o600 })
  try { await chmod(STATE_FILE, 0o600) } catch { /* ignore */ }
}

async function clientFromState(account) {
  const client = createClient()
  const items = []
  if (account.cred) items.push({ key: STORAGE_CREDENTIAL_KEY, value: account.cred })
  if (account.token) items.push({ key: STORAGE_OAUTH_TOKEN_KEY, value: account.token })
  if (account.did) items.push({ key: STORAGE_DID_KEY, value: account.did })
  if (account.userId) items.push({ key: STORAGE_USER_ID_KEY, value: account.userId })
  if (items.length) await client.storage.setItems(items)
  return client
}

async function snapshot(client, account) {
  const cred = await client.storage.get(STORAGE_CREDENTIAL_KEY)
  const token = await client.storage.get(STORAGE_OAUTH_TOKEN_KEY)
  const did = await client.storage.get(STORAGE_DID_KEY)
  const userId = await client.storage.get(STORAGE_USER_ID_KEY)
  return { ...account, cred, token, did, userId, updatedAt: new Date().toISOString() }
}

function replaceAccount(state, account) {
  const idx = state.accounts.findIndex(a => a.name === account.name)
  if (idx >= 0) state.accounts[idx] = account
  else state.accounts.push(account)
}

export async function bindContent(content, name = '') {
  const token = String(content ?? '').trim()
  if (!token) throw new Error('没有拿到 content/token。请从 /account/info/hg 复制 data.content。')
  const client = createClient()
  const { code } = await client.collections.hypergryph.grantAuthorizeCode(token)
  await client.signIn(code)
  const state = await loadState()
  const accountName = clean(name) || `账号${state.accounts.length + 1}`
  const account = await snapshot(client, { name: accountName, content: token })
  // 同一个 userId 覆盖旧条目，避免重复；不同账号追加
  const idx = state.accounts.findIndex(a => a.userId === account.userId)
  if (idx >= 0) state.accounts[idx] = account
  else state.accounts.push(account)
  await saveState(state)
  return account
}

function isAuthError(err) {
  const s = `${err?.message ?? ''} ${JSON.stringify(err?.cause ?? {})}`
  return /401|未登录|10002|cred|token|登录/i.test(s)
}

async function getBindings(client, state) {
  try {
    return await client.collections.player.getBinding()
  } catch (firstErr) {
    // 1) token 过期：先刷新 token，再重试绑定
    try {
      await client.refresh()
      return await client.collections.player.getBinding()
    } catch { /* fall through to rebind */ }
    // 2) cred 过期：用本地保存的 content 重新换 cred/token，再试
    if (state?.content) {
      try {
        const { code } = await client.collections.hypergryph.grantAuthorizeCode(state.content)
        await client.signIn(code)
        return await client.collections.player.getBinding()
      } catch { /* fall through */ }
    }
    throw firstErr
  }
}

function rolesFor(binding) {
  const rows = []
  for (const player of binding.bindingList ?? []) {
    if (binding.appCode === 'arknights') {
      rows.push({ game: '明日方舟', gameId: 1, uid: player.uid, name: player.nickName || player.uid })
    } else if (binding.appCode === 'endfield') {
      const roles = Array.isArray(player.roles) && player.roles.length
        ? player.roles
        : (player.defaultRole ? [player.defaultRole] : [])
      for (const role of roles) {
        rows.push({
          game: '明日方舟：终末地',
          gameId: 3,
          roleId: role.roleId,
          serverId: role.serverId,
          name: role.nickname || role.roleId,
          level: role.level,
        })
      }
    }
  }
  return rows
}

function fmtArknightsAwards(awards) {
  return (awards ?? []).map(a => `${a.resource?.name ?? '未知奖励'}×${a.count ?? 1}`).join('、')
}

function fmtEndfieldAwards(data) {
  const map = data?.resourceInfoMap ?? {}
  return (data?.awardIds ?? []).map(a => {
    const info = map[a.id] ?? {}
    return `${info.name ?? info.resourceName ?? '未知奖励'}×${info.count ?? 1}`
  }).join('、')
}

async function checkOne(client, row) {
  if (row.gameId === 1) {
    const status = await client.collections.game.getAttendanceStatus({ uid: row.uid, gameId: 1 })
    const records = Array.isArray(status?.records) ? status.records : []
    const today = todayKey()
    if (records.some(r => todayKey(Number(r.ts) * 1000) === today)) {
      return { ...row, state: 'already', text: `${row.name}：今天已经签过了` }
    }
    const data = await client.collections.game.attendance({ uid: row.uid, gameId: 1 })
    return { ...row, state: 'ok', text: `${row.name}：签到成功，获得 ${fmtArknightsAwards(data.awards) || '奖励'}` }
  }
  const status = await client.collections.game.getAttendanceStatus({
    gameId: 3, roleId: row.roleId, serverId: row.serverId,
  })
  if (status?.hasToday) return { ...row, state: 'already', text: `${row.name}：今天已经签过了` }
  const data = await client.collections.game.attendance({
    gameId: 3, roleId: row.roleId, serverId: row.serverId,
  })
  return { ...row, state: 'ok', text: `${row.name}：签到成功，获得 ${fmtEndfieldAwards(data) || '奖励'}` }
}

async function checkIn({ dryRun = false } = {}) {
  const state = await loadState()
  if (!state.accounts.length) throw new Error('还没有绑定森空岛。请先用 skland_bind 绑定 content。')
  const lines = []
  for (const account of state.accounts) {
    const label = account.name || account.userId || '账号'
    try {
      const client = await clientFromState(account)
      const { list } = await getBindings(client, account)
      const targets = (list ?? []).filter(b => b.appCode === 'arknights' || b.appCode === 'endfield').flatMap(rolesFor)
      if (!targets.length) {
        lines.push(`【${label}】没有可签到的明日方舟/终末地角色`)
      } else {
        lines.push(`【${label}】`)
        for (const row of targets) {
          try {
            if (dryRun) {
              if (row.gameId === 1) {
                const status = await client.collections.game.getAttendanceStatus({ uid: row.uid, gameId: 1 })
                const today = todayKey()
                const done = (status?.records ?? []).some(r => todayKey(Number(r.ts) * 1000) === today)
                lines.push(`${row.name}：${done ? '今天已签' : '今天未签'}`)
              } else {
                const status = await client.collections.game.getAttendanceStatus({ gameId: 3, roleId: row.roleId, serverId: row.serverId })
                lines.push(`${row.name}：${status?.hasToday ? '今天已签' : '今天未签'}`)
              }
            } else {
              const result = await checkOne(client, row)
              lines.push(result.text)
            }
          } catch (err) {
            lines.push(`${row.name}：失败（${err instanceof Error ? err.message : String(err)}）`)
          }
        }
      }
      const next = await snapshot(client, account)
      replaceAccount(state, next)
      await saveState(state)
    } catch (err) {
      lines.push(`【${label}】失败（${err instanceof Error ? err.message : String(err)}）`)
    }
  }
  return lines
}

export default {
  name: 'skland_checkin',
  description: '森空岛每日签到：支持多账号，循环签到明日方舟（gameId=1）和明日方舟：终末地（gameId=3），会先查今日状态，未签才签。调用前需要先用 skland_bind 绑定 content。dry_run=true 只查状态不签到。签到结果以文本返回；send=true 时若环境支持会自动补发一份，发不出去会明确标注「未发送」。',
  inputSchema: {
    dry_run: { type: 'boolean', description: '只查今天签没签，不执行签到。' },
    send: { type: 'boolean', description: '是否把结果发到当前 QQ 会话，默认 true。' },
  },
  run: async (args, env) => {
    const quiet = args?.send === false
    try {
      const lines = await checkIn({ dryRun: args?.dry_run === true })
      const text = [`【森空岛签到】${todayKey()}`, ...lines].join('\n')
      if (!quiet) {
        const md = env?.caps?.markdown
        if (md) {
          try {
            const sent = await md(text)
            if (sent) return { ok: true, msg: `森空岛签到完成，已发到群里。\n${text}` }
          } catch { /* 发不出去就落到下面的诚实返回 */ }
        }
        return { ok: true, msg: `${text}\n\n[未发送] 这个环境没有可用的自动发送通道（env.caps.markdown 为空或发送失败）。这条结果还没进群，请用你自己的正文播报一次。` }
      }
      return { ok: true, msg: text }
    } catch (err) {
      return { ok: false, msg: `森空岛签到失败：${err instanceof Error ? err.message : String(err)}` }
    }
  },
}
