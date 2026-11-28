# 当前运行状态（2026-11-28）

> 这份文件记录本机实际部署的 QQ 机器人形态、插件清单和已知问题。
> 与 README 的区别：README 讲“这个 npm 包提供什么”，本文讲“这台机器现在跑着什么”。

## 1. 运行形态

| 项目 | 状态 |
|---|---|
| 宿主机 | macOS（MacBook） |
| DSH | DeepSeek Harness 桌面版 |
| profile | `~/.dsh/profiles/desktop` |
| Web GUI | `http://127.0.0.1:<随机端口>`（每次启动会变，见桌面版窗口地址） |
| QQ 网关 | `@zaofan/dsh-qqbot@1.10.43` |
| 旧独立服务 | `com.yangfan.dsh-qqbot-plus` 已 `bootout` + `disable` |
| 微信通道 | 已移除（`wechat-clawbot` / `dsh-plugin-weixin` 均卸载） |

QQ bot 不再是独立 `node` 进程，而是跑在 `DeepSeek Harness.app` 的 DSH Host 内：

```text
DeepSeek Harness.app
  → dsh-desktop-host
    → desktop profile
      → @zaofan/dsh-qqbot
        → QQ 网关（出站 WebSocket）
```

含义：

- 打开桌面版 = QQ bot 在线；
- 退出桌面版 = QQ bot 下线；
- Mac 睡眠 = bot 挂起；
- 不需要、也不应该再启动旧的 `launchd` 服务。

## 2. 模型

| 用途 | provider | model |
|---|---|---|
| 默认模型（新会话） | `qunar` | `aliyun/deepseek-v4.1-flash-1017` |
| QQ 通道 | `qunar` | `tencent/deepseek-v4.1-flash-1017` |
| 识图工具 | `zhipu`（Qunar 兼容网关） | `aliyun/deepseek-v4.1-flash-1017` |
| 视频生成 | `zhipu` | `aliyun/deepseek-v4.1-flash-1017` |

> 注意：`im-qqbot` 固定在 `tencent/deepseek-v4.1-flash-1017`，而 `agent-default-model` 是
> `aliyun/deepseek-v4.1-flash-1017`。QQ 群会话按前者走，Web 新会话按后者走。

## 3. 已安装的 bundle

`~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles`：

```text
@deepseek-ai/dsh-base
@deepseek-ai/dsh-web-app
dshmarket
dsh-plugin-wallpaper-engine
@zaofan/dsh-qqbot
dsh-profile-stats
```

## 4. 本地插件（desktop/plugins）

这些是自写插件，不发布到 npm，通过 `./plugins/<id>/index.mjs` 挂载。

| id | 提供的工具 | 说明 |
|---|---|---|
| `qqbot-vision-tool` | `qqbot_describe_image` | 图片理解 / OCR |
| `qqbot-tts-tool` | `tts_speak` | Edge TTS / Kokoro 语音 |
| `qqbot-bilibili-tool` | `bili_read` / `bili_search` / `bili_up_videos` / `bili_hot` / `bili_frames` | B 站视频、弹幕、评论、缩略图理解 |
| `qqbot-token-tool` | `token_usage` | 会话 token / 上下文统计 |
| `qqbot-paper-tool` | `paper_search` / `paper_read` | OpenAlex / arXiv 论文检索与 PDF 摘录 |
| `qqbot-qqmusic-tool` | `qqmusic_read` | QQ 音乐分享卡片解析 |
| `qqbot-rebang-tool` | `rebang_hot` | 全网热榜（rebang.today） |
| `qqbot-video-tool` | `video_styles` / `bgm_list` / `video_plan` / `video_preview` / `make_video` / `video_agent` | Canvas 代码动画 → MP4 渲染流水线 |
| `qqbot-heartbeat` | （无工具，宿主定时器） | 群聊空闲时主动开口；每日上限、时段、冷却、最近 24h 上下文 |

### 心跳（qqbot-heartbeat）当前参数

```text
enabled:          true
groupId:          <当前群>
quietMinutes:     20      # 安静满 20 分钟才考虑
maxQuietMinutes:  180     # 安静超过 3 小时就不主动
cooldownMinutes:  45
maxPerDay:        2
activeStart/End:  08:00–24:00
chance:           0.35
tickSeconds:      300
```

数据源已改为 `{dataRoot}/.qqbot/msg-history/group_<id>/YYYY-MM-DD.jsonl`，
不再依赖长期不更新的 `msg-content.jsonl`。

## 5. QQ 数据根与扩展

```text
{dataRoot} = /Users/yangfan/PythonProject/dsh-qq/workspace-plus/dshqqbot
```

当前 `{dataRoot}/.qqbot-extensions/`：

| 位置 | 文件 | 作用 |
|---|---|---|
| inbound | `bili-card-url.mjs` | 从 B 站分享卡片 raw 事件提取链接 |
| inbound | `no-wake-on-child-quote.mjs` | 引用子会话转发时不按 @ 处理 |
| inbound | `adult-mode.mjs.disabled` | 成人玩笑模式（已停用） |
| outbound | `abs-image-paths.mjs` | 相对图片路径改绝对路径 |
| outbound | `random-sticker.mjs` | 回复后按概率补一张表情包 |
| tools | `qq_send.mjs` | 主动发群/私聊（心跳、定时任务用） |
| tools | `skland_bind.mjs` / `skland_checkin.mjs` | 森空岛签到（多账号） |
| tools | `bili_share.mjs` / `bing_search.mjs` / `vote.mjs` / `sticker_auto.mjs` | 其他扩展工具 |
| tools | `session_*` / `sessions_list.mjs` | 跨会话投递与查询 |
| hooks | `session-watch-hook.mjs` / `hello-hook.mjs` | 会话盯梢与示例钩子 |
| commands | `会话列表.mjs` / `唤醒.mjs` / `子会话.mjs` | 斜杠命令 |

## 6. 人设与提示词

- 人格唯一来源：`system-prompt.personaPrefix`（小鲸 / 大肥鱼 / 深海女仆版，约 1.4KB）。
- `im-qqbot.groupPrompt`：群行为 + 工具规则（reply_gate / 看图 / 语音 / B 站 / 竞技 / 表情包 / 用量 / 论文 / 音乐 / 热榜 / 视频 / 森空岛）。
- `im-qqbot.directPrompt`：私聊行为。
- 已去掉 `groupPrompt` / `directPrompt` 里重复的人设段，避免多层人格打架。

## 7. 已知问题

| 问题 | 状态 / 原因 |
|---|---|
| `web_search` 报 `WEB_PROVIDER_ERROR` / 402 | `DEEPSEEK_API_KEY` 对应账号余额不足；聊天走 Qunar，不受影响 |
| QQ 群上下文很大（40–60 万 token） | 长会话 + 压缩摘要；可能出现 `pi-ai stream idle timeout`，建议定期压缩或换会话 |
| Mac 锁屏后有时离线 | 电池模式下 1 分钟即系统睡眠；插电或 `pmset` 调睡眠 |
| 桌面版 QQ 悬浮球 | 已通过改 `@zaofan/dsh-qqbot/client/qqbot-settings.js` 的 `DOCK_CSS` 隐藏；插件升级会被覆盖 |
| 旧 `msg-content.jsonl` 不更新 | 心跳已改读 `msg-history`；该文件仅作兜底 |
| 微信个人群 | ClawBot/iLink 机器人无法进个人群，已整体移除微信通道 |

## 8. 迁移历史

### 2026-11-28：从 CLI profile 迁到桌面版

- `@zaofan/dsh-qqbot` 安装进 `desktop`；
- 9 个本地插件复制到 `desktop/plugins`；
- `im-qqbot` / `system-prompt` / 本地插件行合并进 `desktop/cordis.patch.yml`；
- QQ 通道模型改为 `qunar / tencent/deepseek-v4.1-flash-1017`；
- 旧 `launchd` 服务停止并禁用。

### 2026-11-23：微信通道尝试后移除

- 试过 `wechat-clawbot`（只能私聊，不支持群聊）；
- 试过 `dsh-plugin-weixin`（支持群聊配置，但 ClawBot 账号无法被邀请进个人微信群）；
- 结论：个人微信没有 QQ 那种开放机器人体系，整体移除。

## 9. 常用检查命令

```bash
# 桌面版 host 进程
ps -eo pid,command | grep 'dsh-desktop-host.*profiles/desktop' | grep -v grep

# QQ 网关连接（看 443）
lsof -nP -p <host-pid> -a -iTCP | grep 443

# 旧服务必须为空
launchctl print gui/$(id -u)/com.yangfan.dsh-qqbot-plus 2>&1 | grep -E 'state|pid'

# 今日群消息
tail -5 /Users/yangfan/PythonProject/dsh-qq/workspace-plus/dshqqbot/.qqbot/msg-history/group_*/$(date +%F).jsonl
```