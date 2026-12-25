# AgentBoat × ChatGPT Pro Dot｜Phase 1

两台电脑各自运行 Bridge，分别连接本机 Orca 和 AgentBoat。在 ChatGPT 添加两个连接并分别授权，按要找的工作间选入口。Windows 也可以通过 AgentBoat 现有连接向 Mac 小章转达。两端不共享 OAuth、回复文件、图片或消息记录，不能自动故障切换。不要把同一条指令同时发往两个入口。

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

## 用小二、小章等称呼路由

推荐每台机器各自写入 `~/.agentboat/dot-mcp-config.json`，Windows 的 `~` 为当前用户目录。下面示例只允许 Windows 看 Mac，Mac 应填 Windows 侧在连接列表中的实际名称或 ID。

```json
{
  "selfAlias": "小二",
  "allowedPeers": ["AlayadeMac"],
  "peerAliases": {
    "AlayadeMac": ["小章", "章管家"],
    "公司的工作间": "小龟"
  }
}
```

点点负责前台沟通。说「给小二发条消息」时，Windows 入口用 `send_to_workspace_agent` 找本机主助手。说「告诉小章」时，用 `send_to_peer` 把 `peerName` 填成「小章」。日常任务优先让工作间主助手统筹，只有主人明确点名项目时才直接调用 `send_to_project`。Mac 入口把 `selfAlias` 设为「小章」，给 Windows 连接配置「小二」别名。

- `selfAlias` 是可选的本机称呼。`peerAliases` 使用对端名称或连接 ID 作键，值为非空字符串或非空字符串数组。别名不改变白名单。上例中的「小龟」仍然隐藏，只有把对应工作间加入白名单才可见。别名重复时先用 `links_read` 核对连接 ID。非法别名配置会拒绝访问对端。
- `initialize` 读取本机主助手名和白名单内的对端名称及别名。约 1.2 秒仍未取到时返回通用路由说明。修改配置后重新连接或刷新 ChatGPT 工具，更新会话里的称呼。连接和发送工具每次重新读取配置。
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

- 任务为 `AgentBoatDotMcpBridge`，普通用户权限，登录时通过 `conhost.exe --headless` 启动隐藏的 PowerShell，执行 `~/.agentboat/dot-mcp-autostart.ps1`。无需 Windows Script Host 或 VBS。参数和日志重定向保存在启动脚本，日志为 `~/.agentboat/dot-mcp-bridge.log`。任务运行时限设为零，避免 72 小时后被终止。重复启动请求由 `IgnoreNew` 忽略。请用下文 HTTP 检查确认服务就绪。
- 前台调试可单独运行 `& "$bridge\start-bridge.ps1" -InstallProxy`。按 Ctrl+C 停止。支持 `-ExternalUrl`（兼容 `-PublicUrl` 和 `EXTERNAL_URL`）、`-ListenHost`、`-Port`、`-AllowedPeers`、`-Password`。自定义口令只用安全输入取得的变量传入，勿写入命令历史。外部地址只填 HTTPS 根地址。
- 卸载并停止该路径的后台 Bridge 用 `& "$bridge\uninstall-autostart.ps1" -StopBridge`。卸载会清理启动脚本和旧版脚本残留。省略 `-StopBridge` 不主动终止后台进程。停止前会核对任务动作、PID、进程名、桥接路径和授权目录，仅停止匹配的进程树。升级旧任务时先在原安装路径执行新版卸载，再重新安装。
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
| `links_read` | 用 `peerId`、`peerName` （支持配置的别名）或唯一的主助手简称筛选。`refresh: true` 先刷新再读取。查看开放项目、代处理事项、收发状态和附件名。 |
| `get_image` | 使用图片索引的 `taskId`、`kind` 和 `itemId` 或 `artifactId`，以及本机项目标识。 |
| `read_agent_replies` | `target` 可选 `workspace`、`peer` 或默认 `all`。每路默认 5 条，最多 20 条。直接回信与 Home Chat 近况分开返回。 |
| `send_to_workspace_agent` | 指定 `message`，可加 `subject`、图片和 `waitSeconds`（0–15，默认 0）。优先投递本机主 Bot，缺少 Bot 标题时使用工作间已绑定的 Run。 |
| `send_to_project` | 指定本机项目和 `message`，可带图。沿用绑定工作间的消息回执接口，区分直达、排队与待核对。 |
| `send_to_peer` | 明确指定工作间，文字和图片至少一项。通过 AgentBoat 原生消息和文件通道跨机投递。 |
| `submit_feedback` | 必须先取得主人明确指示，严禁自作主张。`confirmText` 保留主人原话。默认本机，代办需 `scope: "peer"` 和工作间标识。 |

### 主助手回信与对端收件

桥接通过 `plugin:alayaella.agentboat` 通道投递 handoff，正文从标准输入传递，使用 `bot:<主助手标题>` 或 `run:<工作间已有编号>`。无需终端身份，不创建或重绑 Run。项目消息、对端发送和反馈继续使用 AgentBoat 本机 HTTP 接口。

1. **直接回复**　主助手在当前对话答复即可。发送前桥接记下 Home Chat 的最近活动时间和答复。在等待期内只有时间前进、答复非空且内容变化时才返回 `source: "homeChat"`。这类答复可能来自同时进行的其他对话，不能当作本次任务的完成凭证。
2. **完整长回复**　投递正文末尾会给主助手本次唯一的 `requestId`。可在该机器的 `~/.agentboat/dot-mcp-replies.jsonl` 用 UTF-8 追加一行，例如 `{"replyTo":"本次请求编号","text":"完整答复","at":"2026-12-24T18:30:00Z"}`。将示意编号替换为正文里的实际值。`at` 可省略，建议写 ISO 时间。等待时按 `replyTo` 精确匹配，完整正文见 `reply.body`，来源为 `jsonl`。文件超过 2 MiB 时停止读取，请先归档。坏行单独跳过，文件含原文，请限制访问。
3. **稍后查收**　超时返回 `pending`，不要重复发信。调用 `read_agent_replies`，指定 `target: "workspace"`，在 `workspace.replies` 按请求编号核对回复，在 `workspace.homeChat` 查看近况。旧版 `~/.agentboat/dot-mcp-bridge-state.json` 若含有效 `bridgeRunId`，仍只读查询其收件箱。

**对端与项目**　对端快照只保留待发预览及近期状态，已收正文取自工作间主收件箱中来源、标题和连接 ID 均匹配的 AgentBoat 来信。收件箱窗口、改名或插件投递延迟都会影响可见记录。附件返回文件名，不提供任意下载。项目结果回查 `project_read`。投递或反馈回执不明时先查原记录，避免重复提交。

**反馈**　先查当前任务和事项，传入 `taskId`、`itemId`、`kind` 和主人原话。决定用 `answer`，验收用 `result: "passed"` 或 `"changes_requested"` 并在 `note` 说明修改，受阻项编号用任务编号并填 `note`。丢弃用 `result: "discarded"`。建议传看到的 `itemRevision`，省略时按当前待处理版本补齐。遇到原 Orca 业务决定要求用户消息来源，改用 `send_to_workspace_agent` 让小二核对真实来源和版本，不伪造来源。

### 自由对话中给点点回图

本机主助手可直接回复漫画或截图。先把图片**复制**到本机 `~/.agentboat/dot-mcp-outbox/`，使用唯一文件名，再向 `~/.agentboat/dot-mcp-replies.jsonl` 追加一行 UTF-8 JSON。以下两种写法任选其一，把 `replyTo` 换成转达正文末尾的实际请求编号。

```jsonl
{"replyTo":"本次请求编号","image":"comic.jpg"}
{"replyTo":"本次请求编号","text":"漫画和分镜都在这里。","images":[{"file":"comic.jpg","label":"漫画"},"storyboard.png"]}
```

- 单张用 `image`，多张用 `images`，每条最多四张。单张和数组里的每项都可用文件名或 `{"file":"comic.jpg","label":"漫画"}`。可以只发图，省略 `text`。
- `send_to_workspace_agent` 等到匹配回复时在 `reply.images` 返回图链。超时后用 `read_agent_replies` 查 `workspace.replies[].images`。点点可直接展示正文中的 Markdown 图片。每次读取选中的回复都会重新签发 15 分钟有效的同域 HTTPS 链接。图片缺失、过期或无效时跳过并返回 `warnings`，保留文字和其他有效图。
- 只接受发图目录直属文件名或该目录中的绝对路径。拒绝子目录、路径穿越、符号链接、目录联接和硬链接。仅支持 PNG、JPEG、WebP、GIF，校验文件头，单张最多 10 MiB。图链持有人在有效期内可以读取图片。
- 服务启动时准备发图目录，运行期间按修改时间清理，最多保留最新 100 张，最长 24 小时。不要在此目录保留唯一原件，也不要复用文件名，以免旧回复再次读取时发出新图片。可在启动或安装自启前设置 `DOT_MCP_OUTBOX_DIR` 指向专用临时目录的绝对路径，切勿指向相册或项目目录。

## 图片和数据边界

- **项目图片**　`get_image` 仅从 `project.summaryImagePreview` 和 `project.artifactPreview` 读取本机登记图片。先取得 `name/type/size/key`，再带键按字节偏移拉取 Base64 分片。仅允许 PNG、JPEG、WebP、GIF，校验文件头，单张最多 10 MiB。结果包含 Markdown 图片和 `imageUrl`、`expiresAt`、`mimeType`、`bytes`、`label`。显式 `includeBase64: true` 时，最多 1.5 MiB 的图另附 MCP 图片块。
- **短期链接**　图片存入 `~/.agentboat/dot-mcp-media`，使用同域 HTTPS 和 HMAC-SHA256 签名。持有链接即可读图，15 分钟失效，重启后旧签名也失效。浏览器可私有缓存 300 秒。过期不删除已保存的副本。
- **从 Dot 转达**　`send_to_workspace_agent`、`send_to_project` 和 `send_to_peer` 按 [OpenAI 文件参数说明](https://developers.openai.com/plugins/reference) 声明 `_meta["openai/fileParams"] = ["image"]`。每次最多一张，限制 15 MiB，按文件头识别 PNG、JPEG、WebP、GIF 并核对声明的 MIME。以下三种情况均支持。
  1. **客户端上传**　优先传 `image`。客户端将上传文件转换为含 `download_url` 的对象，Bridge 通过公网 HTTPS 下载。不能把本地路径字符串直接传给 `image`。
  2. **客户端上传并使用 Fake-IP TUN**　仍传同一 `image` 对象，无需额外参数。下载仅在满足下方条件时允许使用 Fake-IP。
  3. **直接传图片内容**　若客户端无法转换附件且支持 Base64，传纯 `imageBase64`（去掉 Data URL 前缀），可附 `imageMimeType` 和 `imageFileName`。
- **参数组合**　`image` 和 `imageBase64` 只能选一个。随 `image` 附带文件名或 MIME 也可接收。缺少 `image.mime_type` 时用 `imageMimeType` 校验，两者同时提供时须一致。文件名不参与落盘路径。仅提供文件名或 MIME 会报缺少图片内容。
- **下载边界**　只接受无凭据的 HTTPS 公网域名，拒绝 IP 字面量、单段名及内部或保留域名。最多重定向三次，每一跳重新检查域名和全部解析结果，固定连接到已核验的 IP，用该跳原域名发送 SNI 并严格验证 TLS 证书。任一结果涉及回环、私网、CGNAT、链路本地、IPv6 ULA、IPv4 映射的 IPv6 或其他禁用地址，整次下载即被拒绝。
- **Fake-IP 例外**　仅当本机 DNS 服务器或非内部网卡的 IPv4 位于 `198.18.0.0/15` 时，才允许以下附件 CDN 解析到该段：`oaiusercontent.com` 及其子域、`files.openai.com`、`cdn.openai.com` 和 `oaidalleapiprod*.blob.core.windows.net`（星号仅匹配同一账户名内的小写字母和数字）。其他 Azure Blob 域名不享受例外。仍检查每一跳的所有地址和证书，禁止混入私网地址。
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

在 Windows 仓库根目录执行 `node --test bridge/dot-mcp/stdio-server.test.mjs`。测试依赖 PowerShell 和 Git Bash，使用临时目录和随机回环端口，模拟 AgentBoat、Orca 和下载服务，不注册自启、不更改 Funnel。另行验证 Windows 登录任务时，使用独立任务名、临时用户目录和空闲回环端口，避免与正式服务共用口令、授权库或进程。

2026-12-24 在 Windows 实机手动触发隔离任务 `AgentBoatDotMcpSmokeTest-1d572669b1`。计划任务设置读回 `PT0S` 和 `IgnoreNew`，进程链为 conhost、PowerShell、Node、代理与 stdio Node，主窗口句柄均为零。启动日志 190 字节，回环端口 58457 的 `/mcp` 返回 401 和 `X-Accel-Buffering: no`。卸载后复查无临时任务、监听、进程或目录。未进行注销重登。新版上线后仍需在 Dot 核对真实回信、别名路由、项目回执、跨机附件、明确授权的反馈、两端重新登录后的自启和 ChatGPT 授权延续。
