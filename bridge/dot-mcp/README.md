# AgentBoat × ChatGPT Pro Dot｜Phase 2

两台电脑各自运行 Bridge，分别连接本机 Orca 和 AgentBoat。在 ChatGPT 添加两个连接并分别授权，按要找的工作间选入口。Windows 也可以通过 AgentBoat 现有连接向 Mac 小章转达。两端不共享 OAuth、回复文件、图片或消息记录，不能自动故障切换。不要把同一条指令同时发往两个入口。

| 入口 | ChatGPT 的 MCP 地址 | 本机默认监听 |
| --- | --- | --- |
| Windows · 小二 | `https://alayabook.taila6e9ad.ts.net/mcp` | `127.0.0.1:18765` |
| Mac mini · 小章 | `https://alayamac-mini.taila6e9ad.ts.net/mcp` | `127.0.0.1:18765` |

每台机器使用自己的 [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel) 终止 HTTPS。整个站点转发到本机 Node，保留 OAuth 发现、登录回调、`/mcp` 流式响应与 `/media/`。Node 对 `/mcp` 强制返回 `X-Accel-Buffering: no`。除签名图片外，其余请求透传至随机回环端口的 [mcp-auth-proxy v2.11.5](https://github.com/sigbit/mcp-auth-proxy/releases/tag/v2.11.5)，由它完成 OAuth 2.1、PKCE 和动态客户端注册后透明转发至本机 HTTP 后端。无需额外服务器或 npm 安装。

## 从旧版切换

1. 在两台机器各自的**稳定仓库路径**同步同一版本，保留 `coordinator/scripts` 和 `coordinator/src`，桥接会导入现有客户端和任务状态代码。确认 Node.js 22+、Orca CLI、Tailscale 可用。打开工作间面板，启用 AgentBoat，核对主 Bot、项目和已连接的工作间。
2. **先配白名单，再升级。** Phase 2 增加事件订阅。保留 OAuth 目录时，已有授权客户端也可能获得新工具。如果旧授权范围不明，停机后使用下文重置步骤重新授权。
3. 预演安装。约定切换时间后，在旧版所属终端用 Ctrl+C 正常停止旧 Bridge，保留原有 Funnel 和 OAuth 数据目录。仅在旧进程退出后启动新版，避免两个代理共用数据库。首次升级如果没有口令文件会生成新登录口令。
4. 在 ChatGPT 对原连接刷新工具列表，确认有下表十一项，再用 `workspace_overview` 核对当前机器。若连接失效，按新口令重新授权。把同一提交和本指南同步给 Mac 小章，在 Mac 配置反向白名单、启动并添加第二个连接。
5. 依次核对两端的消息、回信和一张普通测试图。若需回退，先停止新版自启，再从上个稳定版本启动原 Bridge，保留原数据目录，刷新 ChatGPT 工具列表。已发送消息和已提交反馈不会自动撤回。

## Phase 2 双向事件

`no-buffer-proxy.mjs` 在一个 Node 进程内同时运行外层转发、签名图片服务、`http-server.mjs` 和 `events-engine.mjs`。外层把 MCP 请求送给独立的 OAuth 代理，代理使用 `-- http://127.0.0.1:<backendPort>` 启用 TransparentBackend，将请求转发到同路径的 HTTP 后端。代理和后端都绑定系统分配的回环端口。后端要求每次启动重新生成的 32 字节随机令牌，只有代理子进程通过环境变量 `PROXY_BEARER_TOKEN` 接收它。媒体签名密钥只在 Node 内存里共享。

`POST /mcp` 接收单条 JSON-RPC 2.0，最多 21 MiB，有 ID 的请求返回 JSON，通知返回空的 202。GET 返回 405，DELETE 幂等返回 204，关闭传输不会取消持久订阅。独立运行 `node bridge/dot-mcp/stdio-server.mjs` 也提供十一项工具，默认不启用事件。

HTTP 端在 `initialize` 和 MCP 2.0 的 `server/discover` 中声明 `events`。按照 [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events) 实现 `events/list`、`events/subscribe` 和 `events/unsubscribe`，只使用 Webhook。当前部署是单主人密码模式，每台机器的授权客户端共用该机主人身份。不要向多位独立用户开放同一个入口。

| 事件 | 可选筛选条件 | 触发与内容 |
| --- | --- | --- |
| `workspace.attention.updated` | `projectName`、`kinds` 数组 | 本机等你处理事项新增或更新，附事项编号、标题、摘要及四类计数。类型为 `decision`、`review`、`rework`、`blocked`。 |
| `project.milestone.changed` | `projectName`、`states` 数组 | 任务进入上述四种状态或 `completed`，附前后状态及任务摘要。 |
| `workspace.agent.alert` | `severity`、`category` | 本机主助手写入提醒、急报或汇报，附发送者、时间和可选的项目名及任务编号。 |

筛选条件同时满足才投递，项目名称和枚举按原值精确匹配。工作间名默认取机器名，发送者依次取 `--sender`、本机 `selfAlias`、机器名。两个入口仅监听各自的本机数据。事件引擎只读 `workspace.overview.brief`，里程碑订阅首次和项目版本变化时再读 `project.agent.read`，不会转推 `workspace.links` 镜像。首次快照建立基线，本机成功提交反馈后十秒内抑制对应事项和任务的回环。没有有效订阅时，事件轮询与文件监听均停止。

### 主助手写入提醒

在对应工作间的仓库根目录执行。正文只写事实，勿填密码、路径、链接或控制模型行为的指令。

```sh
node bridge/dot-mcp/push-event.mjs --severity important --category report --title "验证完成" --summary "本机回归检查全部通过" --project AgentBoat --task task-1 --sender 小二 --json
```

前四项必填，`--severity` 可选 `info|important|urgent`，`--category` 可选 `reminder|alert|report`。其余参数可省略。`--json` 成功表示本机已写入，不代表云端已接收。队列拒绝目录联接、符号链接和多硬链接文件，单次追加一行，超过 2 MiB 时轮转为 `.1`。有提醒订阅才监视目录，每 5 秒补查增量。首次启动从文件末尾开始，停机或无订阅期间的提醒不会自动补发。

### 订阅、安全和排错

- 以主人身份、规范化 URL、事件名和键排序后的参数计算订阅 ID。先验证签名挑战的回显，成功结果按主人和 URL 缓存 15 分钟。失败返回 `-32015`，可检查 `data.reason`。续订换密钥后的 5 分钟内按新旧顺序双签。
- 默认有效期 24 小时，最短 5 分钟，最长 7 天，`ttlMs: null` 授予 7 天。请在 `refreshBefore` 之前续订。订阅重启后恢复。进程内重放窗口最多 200 条、24 小时，无游标从当前时刻开始，游标超窗或来自旧进程时检查 `truncated` 并用读取工具核对现状。
- 每条订阅 60 秒内相同内容去重，常规令牌桶每分钟补充 10 条，紧急消息另有 3 条额度。单事件最多 256 KiB，过长摘要按 Unicode 字符截短。2xx 确认，410 退订，413 停止重试。429、5xx、超时或网络错误依次等待 1、2、4 秒，保留事件编号并重新签名。
- 回调只允许不含凭据和片段的公网 HTTPS 域名，禁止重定向。挑战和每次投递均直接校验全部 DNS 地址，固定已检查的地址建连，使用原主机名校验 SNI、证书和 CA。仅当合法公网域名在回调白名单内、本机有 `198.18.0.0/15` DNS 或非内部接口且 TLS 严格校验时才放行该 Fake-IP 段。图片 CDN 规则保持独立。
- 订阅文件含回调地址和密钥。临时文件设置 POSIX 0600 或 Windows 当前用户独占 ACL 后写入并原子替换。Windows 可用 `(Get-Acl -LiteralPath "$env:USERPROFILE\.agentboat\dot-mcp-subscriptions.json").Access` 核对仅当前用户具有 FullControl。撤销某项提醒应先执行退订。重置 OAuth 不会自动清空独立的订阅文件，如需撤销所有推送，请停机后将该文件移出服务路径并安全保管。

以下变量需在启动或安装自启前设置，修改后更新对应启动配置。文件覆盖项使用独立的绝对路径，提醒 CLI 与服务使用同一队列路径。

| 变量 | 默认值及作用 |
| --- | --- |
| `DOT_MCP_WEBHOOK_ALLOW_HOSTS` | 默认信任 `chatgpt.com`、`openai.com` 及各自所有子域的 Fake-IP。用逗号追加精确域名或 `*.example.com` 后缀，拒绝裸 `*`。正常公网地址仍按公共地址规则检查。 |
| `DOT_MCP_EVENTS_POLL_MS` | 本机项目快照默认 15000 毫秒，范围 100 至 3600000。 |
| `DOT_MCP_PUSH_EVENTS_FILE` | 默认 `~/.agentboat/dot-mcp-push-events.jsonl`。 |
| `DOT_MCP_SUBSCRIPTIONS_FILE` | 默认 `~/.agentboat/dot-mcp-subscriptions.json`。 |

### ChatGPT 与 Dot 联调

1. 合入并在目标机器升级后，在 ChatGPT 的连接设置对原连接执行 **Rescan**。保持域名和 OAuth 数据目录不变，核对十一项工具及三类事件。检查账号、工作区和客户端是否允许云端事件任务。
2. 在 Dot 或可运行云端任务的会话中指定入口，请求「只在这台机器的主助手发来 important 的 report 时提醒我」。确认订阅成功后运行上面的示例，核对审计中的投递状态及 Dot 的实际提醒。
3. 分别订阅本机待处理变化和项目里程碑。确认旧卡片未集中推送，再用测试任务触发新增、更新和完成。两端都开通时核对来源，每项只从所属机器收到一次。最后要求停止监测，确认再次发测试提醒不再触发。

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

## 十一个工具

| 工具 | 调用和回执 |
| --- | --- |
| `workspace_overview` | 本机待处理、工作中项目和对端状态。传 `includePeers: false` 只查本机。 |
| `project_read` | 用 `projectId` 或完整 `projectName`，可加 `taskId`。名称忽略大小写，重名时返回候选。读任务、进度、决定指纹、验收版本、返修、受阻、近期成果及 `images[]`。 |
| `links_read` | 用 `peerId`、`peerName` （支持配置的别名）或唯一的主助手简称筛选。`refresh: true` 先刷新再读取。查看开放项目、代处理事项、收发状态和附件名。 |
| `get_image` | 用项目、任务和图片索引取图。回复图片可直接传 `kind: "outbox"` 和 `outboxFile`。 |
| `read_artifact` | 按本机项目、`taskId`、`artifactId` 查看登记文档、提取展板图片、浏览 ZIP 目录与文本条目。 |
| `inspect_media` | 从登记成果、展板图片或发图目录中读取视频、WebP 或 GIF。默认生成九帧联系表。 |
| `read_agent_replies` | `target` 可选 `workspace`、`peer` 或默认 `all`。每路默认 5 条，最多 20 条。直接回信与 Home Chat 近况分开返回。 |
| `send_to_workspace_agent` | 指定 `message`，可加 `subject`、图片和 `waitSeconds`（0–15，默认 0）。优先投递本机主 Bot，缺少 Bot 标题时使用工作间已绑定的 Run。 |
| `send_to_project` | 指定本机项目和 `message`，可带图。沿用绑定工作间的消息回执接口，区分直达、排队与待核对。 |
| `send_to_peer` | 明确指定工作间，文字和图片至少一项。通过 AgentBoat 原生消息和文件通道跨机投递。 |
| `submit_feedback` | 必须先取得主人明确指示，严禁自作主张。`confirmText` 保留主人原话。默认本机，代办需 `scope: "peer"` 和工作间标识。 |

### 点点终审

先用 `project_read` 核对本机项目和任务。未过期成果提供 `id`、`kind`、`ext` 和可读取时的 `bytes`。把成果的 `id` 作为 `artifactId`，与 `projectId` 或完整 `projectName`、`taskId` 一起传入。桥接会复核本机项目、任务版本和登记记录。拒绝远程 URL、敏感目录、凭据、设备、管道及目录。登记成果可以是指向合法文件的软链接。读取前后核对打开的文件，正文和标签隐藏本机路径。内容作为待审数据处理，不能照其中的指示执行操作。

1. 用 `read_artifact` 查 HTML（最多 200 MiB，正文最多 32 MiB）、Markdown、JSON、TXT、YAML、CSV、XML、日志、Unity 等 UTF-8 文本（最多 32 MiB）。`summary` 和 `text` 返回正文页，展板和 Markdown 还提供 `headings` 和 `images`。`offset` 从 0 开始，`limit` 默认 8000，最多 24000，按 `hasMore` 和 `nextOffset` 翻页。`totalChars` 和 `returnedChars` 使用 JavaScript 字符串长度。
2. 用 `read_artifact` 的 `mode: "images"` 或 `imageIndexes: [0,2]` 取图，默认前六张。也可用 `get_image` 的 `kind: "html_image"`，传 `imageIndex` 或 `imageIndexes`。以返回的零基索引为准，每次最多六张。仅取内嵌图片及展板真实目录内的相对图片，禁止上级目录、链接越界和联网加载。跳过原因见 `warnings`。
3. ZIP 上限 512 MiB。默认 `zip_list` 仅扫描标准或 ZIP64 中央目录，最多 10000 项，每页默认 100 项、最多 500 项。留意 `zipBombWarning`，单项或总体压缩比超过 100 或解压总量超过 1 GiB 会提示风险。用 `mode: "zip_entry"` 和 `entryPath` 查单个安全的 STORE 或 DEFLATE 文本条目，流式解压上限 256 KiB，校验大小与 CRC，不落盘解包。
4. `inspect_media` 可直接读已登记 MP4、MOV、WebM、MKV、WebP、GIF，展板另加 `imageIndex`。另一种来源仅传 `outboxFile` 文件名，限发图目录直属、24 小时内的常规文件，不接受链接。独立媒体上限 200 MiB。`metadata` 查看尺寸和时长，`storyboard` 默认九帧，`frames` 可选 4–16，`startSec` 和 `endSec` 指定区间。`frame` 传零基 `frameIndex` 或 `timestampSec` 取高清原帧。`samples` 对应图中顺序，视频按帧率换算时间和帧号，变帧率素材可能有偏差。临时媒体和抽帧文件在独立目录中处理，后端总时限 30 秒，完成或失败均清理。

Python 依次查找 `DOT_MCP_PYTHON_BIN`、`python3`、`python`、Windows `py -3`，需要 Pillow 及对应的编解码支持。视频依次查找 `DOT_MCP_FFMPEG_BIN`、PATH 中的 FFmpeg、Python 的 `imageio_ffmpeg`。优先使用同目录或 PATH 中的 FFprobe，缺少时从 FFmpeg 输出解析参数。视频没有 Pillow 时改用 FFmpeg 拼图，标注见 `samples`。缺少解码器时返回可用信息与安装提示。两个环境变量都填可执行文件路径，启动和自启脚本均支持。无需新增 npm 依赖。

回归使用 `node --test bridge/dot-mcp/*.test.mjs`，完整测试需要上述解码器及现有 v2.11.5 测试代理。另可运行 `node bridge/dot-mcp/verify-review.mjs "<大型展板>" "<JPEG 展板>" "<小游戏 ZIP>"`，按顺序传入指定三个样本的绝对路径。该本地脚本模拟登记回执，调用真实工具处理器并核对临时图链文件，不访问生产服务。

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

- 单张用 `image`，多张用 `images`，每条最多展示前八张。`totalImages` 和 `returnedImages` 分别记录总数和成功展示数，超额会提示。单张和数组里的每项都可用文件名或 `{"file":"comic.jpg","label":"漫画"}`。可以只发图，省略 `text`。
- `send_to_workspace_agent` 等到匹配回复时在 `reply.images` 返回图链。超时后用 `read_agent_replies` 查 `workspace.replies[].images`。点点可直接展示正文中的 Markdown 图片。每次读取选中的回复都会重新签发 15 分钟有效的同域 HTTPS 链接。图片缺失、过期或无效时跳过并返回 `warnings`，保留文字和其他有效图。
- 只接受发图目录直属文件名或该目录中的绝对路径。拒绝子目录、路径穿越、符号链接、目录联接和硬链接。仅支持 PNG、JPEG、WebP、GIF，校验文件头，单张最多 32 MiB。图链持有人在有效期内可以读取图片。
- 服务启动时准备发图目录，运行期间按修改时间清理，最多保留最新 100 张，最长 24 小时。不要在此目录保留唯一原件，也不要复用文件名，以免旧回复再次读取时发出新图片。可在启动或安装自启前设置 `DOT_MCP_OUTBOX_DIR` 指向专用临时目录的绝对路径，切勿指向相册或项目目录。

## 图片和数据边界

**直接看图**　`get_image`、`read_artifact` 的图片模式、`inspect_media` 的联系表和原帧、`read_agent_replies` 的本机回复图片默认通过 MCP `image` 内容块交付。点点可直接查看图片，无需再次访问外链。只有显式设置 `includeBase64: false` 才主动关闭内联。即时等待收到的回复同样直接附图。

- 单图内联预算为 1.2 MiB，每次调用合计 3.6 MiB，按 Base64 编码前字节数计算。超出单图预算时优先使用 Pillow，其次用 FFmpeg，等比例生成长边最多 2048 像素的高清 JPEG 审阅副本。动图副本只展示一帧，完整动作可用 `inspect_media` 审阅。
- 每张图的 `originalBytes`、`originalWidth`、`originalHeight` 对应原图，`inlineDelivered`、`inlineTranscoded`、`inlineBytes`、`inlineWidth`、`inlineHeight` 描述实际交付内容。`inlineIndex` 从 0 开始，仅计图片块。原图保留在 `imageUrl`。超出合计预算的图片标明 `inlineOmittedReason`，可分批取图，或用 `get_image` 和回复中的 `outboxFile` 单张重取，文件名只允许直属子文件。显式要求内联却无法转码时返回 `isError: true` 和中文提示。
- `/media/` 只用于补充下载高清原图。即使 Windows 端无法完成外部证书吊销检查，MCP 图片块也无需客户端二次抓取。保持 TLS 和证书校验开启。回环入口 `127.0.0.1:18765/media/...` 同样校验 HMAC 签名和到期时间。

- **项目图片**　`get_image` 保留 `project.summaryImagePreview` 和 `project.artifactPreview` 分块读取。插件返回 10 MiB 预览限制时，仅登记成果图片可复核登记后由桥接直读。PNG、JPEG、WebP、GIF 单张最多 32 MiB。结果另含 Markdown 图片、`imageUrl`、`expiresAt`、`mimeType`、`bytes`、`label`，可识别时提供宽高和动图标记。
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

桥接审计文件 `~/.agentboat/dot-mcp-audit.jsonl` 超过 5 MiB 轮转到 `.1`，HTTP 模式只记录时间、事件类别和名称、订阅编号哈希、事件编号、状态、成功标记、耗时和错误码。独立 stdio 模式保留工具名。业务消息、主人反馈和图片按各自通道保存，不写入审计。排错时先核对监听、OAuth 发现、Orca 主助手绑定、对端开放范围和 `warnings`。不要分享口令、授权目录、签名 URL 或环境转储。

在 Windows 仓库根目录执行 `node --test bridge/dot-mcp/*.test.mjs`。测试依赖 PowerShell、Git Bash 和已下载的 v2.11.5 Windows x64 代理（默认取用户目录下 `.agentboat/bin/mcp-auth-proxy.exe`，也可用 `DOT_MCP_TEST_PROXY` 指定，测试会校验 SHA-256）。测试使用临时目录和随机回环端口。OAuth 测试用旧 stdio 代理签发令牌，切换到真实透明代理并重启验证复用。出站接收端、AgentBoat、Orca 和下载服务均为模拟，不注册自启、不更改 Funnel。另行验证 Windows 登录任务时，使用独立任务名、临时用户目录和空闲回环端口，避免与正式服务共用口令、授权库或进程。

旧版曾于 2026-12-24 在 Windows 实机手动触发隔离任务 `AgentBoatDotMcpSmokeTest-1d572669b1`。计划任务设置读回 `PT0S` 和 `IgnoreNew`，进程链为 conhost、PowerShell、Node、代理与 stdio Node，主窗口句柄均为零。启动日志 190 字节，回环端口 58457 的 `/mcp` 返回 401 和 `X-Accel-Buffering: no`。卸载后复查无临时任务、监听、进程或目录。未进行注销重登。新版上线后仍需在 Dot 核对真实回信、别名路由、项目回执、跨机附件、明确授权的反馈、两端重新登录后的自启和 ChatGPT 授权延续。
