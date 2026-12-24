# AgentBoat × ChatGPT Pro Dot｜Phase 1

两台电脑各自运行 Bridge，分别连接本机 Orca 和 AgentBoat。在 ChatGPT 添加两个连接并分别授权，按要找的工作间选入口。Windows 也可以通过 AgentBoat 现有连接向 Mac 小章转达。两端不共享 OAuth、桥接 Run、图片或消息记录，不能自动故障切换。不要把同一条指令同时发往两个入口。

| 入口 | ChatGPT 的 MCP 地址 | 本机默认监听 |
| --- | --- | --- |
| Windows · 小二 | `https://alayabook.taila6e9ad.ts.net/mcp` | `127.0.0.1:18765` |
| Mac mini · 小章 | `https://alayamac-mini.taila6e9ad.ts.net/mcp` | `127.0.0.1:18765` |

每台机器使用自己的 [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel) 终止 HTTPS。整个站点转发到本机 Node，保留 OAuth 发现、登录回调、`/mcp` 流式响应与 `/media/`。Node 对 `/mcp` 强制返回 `X-Accel-Buffering: no`。除签名图片外，其余请求透传至随机回环端口的 [mcp-auth-proxy v2.11.5](https://github.com/sigbit/mcp-auth-proxy/releases/tag/v2.11.5)，由它启动 stdio 子进程。无需额外服务器或 npm 安装。

## 从 Phase 0 切换

1. 在两台机器各自的**稳定仓库路径**同步同一版本，保留 `coordinator/scripts` 和 `coordinator/src`，桥接会导入现有客户端和任务状态代码。确认 Node.js 22+、Orca CLI、Tailscale 可用。打开工作间面板，启用 AgentBoat，核对主 Bot、项目和已连接的工作间。
2. **先配白名单，再升级。** Phase 1 增加写入。保留 OAuth 目录时，已有授权客户端也可能获得新工具。如果旧授权范围不明，停机后使用下文重置步骤重新授权。
3. 预演安装。约定切换时间后，在 Phase 0 所属终端用 Ctrl+C 正常停止旧 Bridge，保留原有 Funnel 和 OAuth 数据目录。仅在旧进程退出后启动新版，避免两个代理共用数据库。首次升级如果没有口令文件会生成新登录口令。
4. 在 ChatGPT 对原连接刷新工具列表，确认有下表九项，再用 `workspace_overview` 核对当前机器。若连接失效，按新口令重新授权。把同一提交和本指南同步给 Mac 小章，在 Mac 配置反向白名单、启动并添加第二个连接。
5. 依次核对两端的消息、回信和一张普通测试图。若需回退，先停止新版自启，再从上个稳定版本启动原 Bridge，保留原数据目录，刷新 ChatGPT 工具列表。已发送消息和已提交反馈不会自动撤回。

## 限制可见工作间

推荐每台机器各自写入 `~/.agentboat/dot-mcp-config.json`，Windows 的 `~` 为当前用户目录。下面示例只允许 Windows 看 Mac，Mac 应填 Windows 侧在连接列表中的实际名称或 ID。

```json
{ "allowedPeers": ["AlayadeMac"] }
```

- 优先使用稳定、唯一的连接 ID。名称或 ID 必须完全匹配，白名单不使用助手简称。未配置或空数组会显示全部在线和离线对端，未完成配对的连接不显示。无效配置会暂停对端访问。
- `DOT_MCP_CONFIG_FILE` 指定其他文件。环境变量 `DOT_MCP_ALLOWED_PEERS=AlayadeMac,公司的工作间` 优先于文件，Windows 可传 `-AllowedPeers`，Mac 可传 `--allowed-peers`。安装时传入的名单会保存在自启配置中。以后要随时修改文件，安装时不要设置名单参数或相应环境变量。
- 白名单约束总览、连接、对端来信、对端发送和代处理。它不屏蔽本机的项目正文和主聊天摘要。本机文本可能提到其他工作间。只授权可信的 ChatGPT 账号。
- 对方需要在 AgentBoat 主动开放项目详情并允许代处理。桥接只接受在线对方报告中拥有 `feedback` 的项目，并使用该项目的 `feedback.revision`。本机连接配置的 `delegateFeedback` 控制对方能否替本机操作，两个方向独立。

## Windows x64

在仓库根目录用 PowerShell 5.1 或 7 执行。先确认当前用户可以注册个人登录任务。以下预演均不写用户目录、不下载、不注册。

```powershell
$bridge = '.\bridge\dot-mcp'
& "$bridge\start-bridge.ps1" -InstallProxy -DryRun
& "$bridge\install-autostart.ps1" -DryRun
& "$bridge\uninstall-autostart.ps1" -StopBridge -DryRun
```

**正式安装**会下载或校验代理、准备口令并注册当前用户登录任务。先停止同端口的旧桥接。

```powershell
& "$bridge\install-autostart.ps1" -ExternalUrl https://alayabook.taila6e9ad.ts.net -Port 18765
Start-ScheduledTask -TaskName AgentBoatDotMcpBridge
```

- 任务为 `AgentBoatDotMcpBridge`，普通用户权限，登录时通过 `~/.agentboat/dot-mcp-hidden.vbs` 隐藏窗口启动。日志为 `~/.agentboat/dot-mcp-bridge.log`。WScript 启动后即返回，任务状态不能证明 HTTP 已就绪。
- 前台调试可单独运行 `& "$bridge\start-bridge.ps1" -InstallProxy`。按 Ctrl+C 停止。支持 `-ExternalUrl`（兼容 `-PublicUrl` 和 `EXTERNAL_URL`）、`-ListenHost`、`-Port`、`-AllowedPeers`、`-Password`。自定义口令只用安全输入取得的变量传入，勿写入命令历史。外部地址只填 HTTPS 根地址。
- 卸载并停止该路径的后台 Bridge 用 `& "$bridge\uninstall-autostart.ps1" -StopBridge`。省略 `-StopBridge` 只移除任务和 VBS，现有进程继续运行。脚本会按 PID、进程名和桥接路径核对进程，不按端口终止。
- 固定校验 Windows amd64 SHA-256 为 `7fdbed7e1fece8849102514b59aef78fb9111a2c1dd1eef4809dbfd23ee78665`。

## macOS

在 Mac 的仓库根目录执行。安装器写入 `~/Library/LaunchAgents/com.agentboat.dot-mcp.plist`，保留 Node 路径并设置 `RunAtLoad`、`KeepAlive`，安装后立即加载，以后在用户登录后自动启动。日志为 `~/Library/Logs/agentboat-dot-mcp.log`。若 Orca 不在标准位置，请在安装前设置 `ORCA_CLI_COMMAND` 为可执行文件的绝对路径。

```bash
cd bridge/dot-mcp
bash start-bridge.sh --install-proxy --dry-run
bash install-autostart-macos.sh --dry-run
bash uninstall-autostart-macos.sh --dry-run

# 正式安装并启动
bash install-autostart-macos.sh --external-url https://alayamac-mini.taila6e9ad.ts.net --port 18765
launchctl print "gui/$(id -u)/com.agentboat.dot-mcp"

# 需要停用时执行
bash uninstall-autostart-macos.sh
```

前台单独运行 `bash start-bridge.sh --install-proxy`。脚本按架构选择官方二进制，安装和每次启动都校验 SHA-256。

| 架构 | SHA-256 |
| --- | --- |
| darwin-arm64 | `006816461378f51882791ce8a88aeb47bf43aecd4573c57de73dd46390fa8026` |
| darwin-amd64 | `0e9838522ab37de5044bd9cf71ce1e11e9c4e30521f4e01a94ba7eb9c489b469` |

## Funnel 与 ChatGPT

- 两台机器分别执行 `tailscale funnel status`。只在尚未开放并确认需要公开该站点时执行 `tailscale funnel --bg 18765`，按 Tailscale 提示授权。若输出域名与表格不同，同步修改启动参数和 ChatGPT 地址。脚本不会更改 Funnel。
- 默认回环适合本机 Funnel。前台兼容 RFC1918 或 Tailscale IPv4，使用非回环监听时需另行限制明文 HTTP 访问。不要绑定通配地址或公网网卡。
- 正式部署后，本机执行 `curl -i http://127.0.0.1:18765/mcp`（Windows 用 `curl.exe`），未登录应返回 401、OAuth 挑战和禁缓冲头。公网根地址下的 `/.well-known/oauth-protected-resource/mcp` 与 `/.well-known/oauth-authorization-server` 应能返回发现信息。
- 在 ChatGPT 连接设置添加上表完整 `/mcp` 地址，选择 OAuth，在对应机器的登录页输入首次显示的口令并确认授权。登录信息和图片签名不要发给助手。
- 两端都要求用户已登录、机器在线、Orca 工作间可用。自启只负责 Bridge，休眠、离线或退出 Orca 时查询可能失败。卸载不会删除授权资料或更改已配置的公网入口。

## 九个工具

| 工具 | 调用和回执 |
| --- | --- |
| `workspace_overview` | 本机待处理、工作中项目和对端状态。传 `includePeers: false` 只查本机。 |
| `project_read` | 用 `projectId` 或完整 `projectName`，可加 `taskId`。名称忽略大小写，重名时返回候选。读任务、进度、决定指纹、验收版本、返修、受阻、近期成果及 `images[]`。 |
| `links_read` | 用 `peerId`、`peerName` 或唯一的主助手简称筛选。`refresh: true` 先刷新再读取。查看开放项目、代处理事项、收发状态和附件名。 |
| `get_image` | 使用图片索引的 `taskId`、`kind` 和 `itemId` 或 `artifactId`，以及本机项目标识。 |
| `read_agent_replies` | `target` 可选 `workspace`、`peer` 或默认 `all`。每路默认 5 条，最多 20 条。直接回信与 Home Chat 近况分开返回。 |
| `send_to_workspace_agent` | 指定 `message`，可加 `subject`、图片和 `waitSeconds`（0–15，默认 0）。仅用专用 Run 投递，等待时每 1.5 秒按消息编号查收。 |
| `send_to_project` | 指定本机项目和 `message`，可带图。沿用绑定工作间的消息回执接口，区分直达、排队与待核对。 |
| `send_to_peer` | 明确指定工作间，文字和图片至少一项。通过 AgentBoat 原生消息和文件通道跨机投递。 |
| `submit_feedback` | 必须先取得主人明确指示，严禁自作主张。`confirmText` 保留主人原话。默认本机，代办需 `scope: "peer"` 和工作间标识。 |

**收件边界**　首次转给本机主助手时才创建 `AgentBoat Dot Bridge` 专用 Run，编号保存在 `~/.agentboat/dot-mcp-bridge-state.json`，不改任何绑定。超时返回 `pending`，稍后主动调用 `read_agent_replies`。Home Chat 仅提供最近问答摘要，不能证明某条消息已办妥。对端快照只保留待发预览及近期状态，已收正文取自工作间主收件箱中来源、标题和连接 ID 均匹配的 AgentBoat 来信。收件箱窗口、改名或插件投递延迟都会影响可见记录。附件返回文件名，不提供任意下载。项目结果回查 `project_read`。投递或反馈回执不明时先查原记录，避免重复提交。

**反馈**　先查当前任务和事项，传入 `taskId`、`itemId`、`kind` 和主人原话。决定用 `answer`，验收用 `result: "passed"` 或 `"changes_requested"` 并在 `note` 说明修改，受阻项编号用任务编号并填 `note`。丢弃用 `result: "discarded"`。建议传看到的 `itemRevision`，省略时按当前待处理版本补齐。遇到原 Orca 业务决定要求用户消息来源，改用 `send_to_workspace_agent` 让小二核对真实来源和版本，不伪造来源。

## 图片和数据边界

- **发给 Dot**　仅从 `project.summaryImagePreview` 和 `project.artifactPreview` 读取本机登记图片。先取得 `name/type/size/key`，再带键按字节偏移拉取 Base64 分片。仅允许 PNG、JPEG、WebP、GIF，校验文件头，单张最多 10 MiB。结果包含 Markdown 图片和 `imageUrl`、`expiresAt`、`mimeType`、`bytes`、`label`。显式 `includeBase64: true` 时，最多 1.5 MiB 的图另附 MCP 图片块。
- **短期链接**　图片存入 `~/.agentboat/dot-mcp-media`，使用同域 HTTPS 和 HMAC-SHA256 签名。持有链接即可读图，15 分钟失效，重启后旧签名也失效。浏览器可私有缓存 300 秒。过期不删除已保存的副本。
- **从 Dot 转达**　三项发送工具按 [OpenAI 文件参数说明](https://developers.openai.com/plugins/reference) 声明 `_meta["openai/fileParams"] = ["image"]`。客户端提供 `image.download_url` 和可选文件信息，或提供纯 `imageBase64` 与可选 `imageMimeType`、`imageFileName`，每次一张，不能混用。只接受 HTTPS，逐跳检查全部 DNS 地址并固定连接地址，最多重定向三次。限制 15 MiB，校验相同四种图片文件头。原文件名不参与落盘。
- **收件目录**　`~/.agentboat/dot-mcp-inbox` 使用时间戳和随机 UUID，保留最多 100 张、最长 24 小时。主助手和本机项目收到本地路径，对端收到原生文件传输。服务运行期间定时清理，停机期间积压文件下次启动清理。POSIX 目录和文件使用 0700 和 0600，Windows 依赖用户目录 ACL。
- **真机限制**　客户端能否水合上传、展示 Markdown 图片、显示 MCP 图片块、在语音会话中调用写工具，仍需在目标 ChatGPT 和 Dot 版本逐项核对。若未收到图片参数，请使用支持上传的客户端。没有 Shell、任意文件读写、项目删除或断连工具。工具返回的文本和图片均作为数据处理。

## 授权、日志和验证

口令保存在 `~/.agentboat/dot-mcp-password`，首次安装或前台启动生成 24 字节随机值并仅显示一次，后台不打印。OAuth 注册和令牌保存在 `~/.agentboat/dot-mcp-proxy`，同机同域重启可复用有效授权。不要跨机器复制这些文件。

操作前先停掉对应的前台或自启实例。仅更换登录口令用 Windows `-RotatePassword` 或 Mac `--rotate-password`，已有令牌可能继续有效。要吊销全部授权，使用以下命令之一，随后重新启动并授权。重置会归档原目录并轮换口令，归档含敏感材料，请妥善保管，勿恢复旧密钥。

```powershell
& .\bridge\dot-mcp\start-bridge.ps1 -ResetAuth -PrepareOnly
```

```bash
bash bridge/dot-mcp/start-bridge.sh --reset-auth --prepare-only
```

桥接审计文件 `~/.agentboat/dot-mcp-audit.jsonl` 超过 5 MiB 轮转到 `.1`，仅记事件、工具名、时间、耗时、状态和错误码。业务消息、主人反馈和图片按各自通道保存，不写入审计。排错时先核对监听、OAuth 发现、Orca 主助手绑定、对端开放范围和 `warnings`。不要分享口令、授权目录、签名 URL 或环境转储。

在 Windows 仓库根目录执行 `node --test bridge/dot-mcp/stdio-server.test.mjs`。测试依赖 PowerShell 和 Git Bash，使用临时目录和随机回环端口，模拟 AgentBoat、Orca 和下载服务，不注册自启、不更改 Funnel。上线后仍需验证真实回信、项目回执、跨机附件、用户明确授权的反馈、两端重新登录后的自启和 ChatGPT 授权延续。
