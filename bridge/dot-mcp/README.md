# AgentBoat × Dot 只读桥接

独立进程复用 AgentBoat 已有的本机只读接口，不改插件、不装 npm 包。只提供 `workspace_overview`，没有写入、终端或文件工具。

```text
ChatGPT / Dot → https://mcp.alaya.myds.me:29543/mcp
  → 群晖 Nginx（终止 TLS，透传整个站点）
  → 家庭局域网 → AlayaBook 固定 IP:18765（Node 流式透传）
  → 127.0.0.1:随机端口 → mcp-auth-proxy（OAuth、DCR、PKCE、Streamable HTTP）
  → stdio → Node.js → installedRequest → Orca 工作间
```

推荐独立子域名和高端口 **https://mcp.alaya.myds.me:29543**。据 NAS 管理方核对，家宽公网 80/443 不可用，泛解析和 Let's Encrypt 泛域名证书覆盖 `*.alaya.myds.me`（本次证书有效至 2027-03-02）。备选 38443、39443，已占 8088、28443、32775、39247，预留 29443。若 ChatGPT 云端拒连高端口，另备可达的标准 443 入口，改 `EXTERNAL_URL`、调整反代并重新绑定即可，无需改代码。脚本不会配置 NAS、防火墙或公网转发。

## Windows 快速开始

使用 Windows x64、PowerShell 5.1 或 7、Node.js 22+，在仓库根目录打开终端。先启用 AgentBoat 并打开 Orca 工作间面板。

```powershell
$start = '.\bridge\dot-mcp\start-bridge.ps1'
# 仅预演，不下载、不启动。默认仅绑定回环。
& $start -ExternalUrl https://mcp.alaya.myds.me:29543 -InstallProxy -DryRun

# 本机回环自测。example.invalid 只用于生成发现地址，不访问该域名。
& $start -ExternalUrl https://example.invalid -InstallProxy
```

另开终端执行 `curl.exe -i http://127.0.0.1:18765/mcp`，应返回 401 和带 `resource_metadata` 的挑战。检查 `/.well-known/oauth-protected-resource/mcp` 和 `/.well-known/oauth-authorization-server` 应返回 JSON。按 **Ctrl+C** 停止本机自测，再切换到正式基址。正式使用前按文末方法重置自测状态。

- `-ExternalUrl`（别名 `-PublicUrl`）优先于 `EXTERNAL_URL`，必须是 HTTPS 根地址，不填 `/mcp`。外部端口与本机 `-Port` 独立。
- `-ListenHost` 优先于 `DOT_MCP_LISTEN_HOST`，默认 `127.0.0.1`。另允许 [RFC 1918](https://www.rfc-editor.org/rfc/rfc1918) 的 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 和 Tailscale 地址段 `100.64.0.0/10`。拒绝 `0.0.0.0` 和公网 IPv4。
- 首次 `-InstallProxy` 从 [v2.11.5 官方 Release](https://github.com/sigbit/mcp-auth-proxy/releases/tag/v2.11.5) 下载 `mcp-auth-proxy-windows-amd64.exe`，校验脚本固定的 SHA-256 后安装为 `~\.agentboat\bin\mcp-auth-proxy.exe`。后续启动仍会校验。
- 默认每次启动随机生成 24 字节口令，在终端显示一次，本次进程内可重复登录。也可传 `-Password $secret`，请用安全输入取得变量，避免明文写入历史。口令经子进程环境提供，勿转发终端记录或环境转储。
- [官方说明](https://github.com/sigbit/mcp-auth-proxy/blob/v2.11.5/README.md)和[实现](https://github.com/sigbit/mcp-auth-proxy/blob/v2.11.5/pkg/backend/proxy.go)确认 `-- node ...` 直接托管 stdio 并提供无状态 Streamable HTTP `/mcp`，无需 supergateway。Windows 实测参数为 `--no-auto-tls --listen 127.0.0.1:<随机端口> --external-url <基址> --data-path <目录>`，关闭自动 TLS 用 `--no-auto-tls`，没有 `--no-tls`。脚本设置 `--refresh-token-grace-period 0s`，认证和令牌策略由代理管理。

## 家庭局域网与 DSM 原生反代

NAS 未安装 Tailscale。路由器为 AlayaBook 的实际入网网卡绑定固定 IPv4，候选地址为 `192.168.49.9` 或 `192.168.50.141`。选择 NAS 可以直达的一个地址，下文以 `192.168.49.9` 为例。回源 HTTP 会传输登录信息和令牌，仅使用可信、隔离的家庭网络。

### 1. 限定 Windows 入站来源

联调时在管理员 PowerShell 确认网卡、固定 IP 和 NAS 实际源地址。检查入站默认阻止，并移除冲突的宽泛 Node 放行规则。不要在系统弹窗中放行所有网络。下例的 `$node` 必须与启动脚本 `-DryRun` 打印的 **node.exe 完整路径**相同，替换 NAS 地址后再执行。[防火墙规则说明](https://learn.microsoft.com/powershell/module/netsecurity/new-netfirewallrule)

```powershell
$pc = '192.168.49.9'
$nas = '<NAS局域网IP>'
$nic = (Get-NetIPAddress -AddressFamily IPv4 -IPAddress $pc -ErrorAction Stop).InterfaceAlias
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
New-NetFirewallRule -Name AgentBoatDotMcp -DisplayName AgentBoatDotMcp -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 18765 -LocalAddress $pc -InterfaceAlias $nic -RemoteAddress $nas -Program $node
```

### 2. 启动 Windows 桥接

```powershell
$env:EXTERNAL_URL = 'https://mcp.alaya.myds.me:29543'
$env:DOT_MCP_LISTEN_HOST = '192.168.49.9'
& .\bridge\dot-mcp\start-bridge.ps1 -Port 18765 -InstallProxy
```

`node.exe` 监听指定地址的 18765，`mcp-auth-proxy.exe` 仅听随机回环端口。若更改 `-Port`，同步更新 Windows 防火墙和 DSM 目的地。用 NAS 从内网请求 `http://192.168.49.9:18765/mcp`，应返回 401、`WWW-Authenticate` 和 `X-Accel-Buffering: no`。其他局域网设备应无法连接。

### 3. 填写群晖原生面板

在 **DSM 控制面板 → 登录门户 → 高级 → 反向代理服务器 → 新增** 中按下表填写。[群晖配置说明](https://kb.synology.com/en-me/DSM/help/DSM/AdminCenter/system_login_portal_advanced)

| 字段 | 设置 |
| --- | --- |
| 名称 | AgentBoat Dot |
| 来源 | HTTPS / `mcp.alaya.myds.me` / `29543` |
| 目的地 | HTTP / `192.168.49.9`（AlayaBook 固定局域网 IP） / `18765` |
| 路径 | 独占根路径，不加前缀，原样转发 `/.well-known/*`、`/.idp/*`、`/.auth/*` 和 `/mcp`，保留查询串 |
| 自定义标题 | 保留标准转发头。核对 Host、X-Forwarded-Host 均含外部端口，X-Forwarded-Proto 为 https，X-Forwarded-For 来自可信入口。保留 Authorization、Cookie 和 MCP 会话头，避免重复添加 |
| 高级设置 | 上游 HTTP/1.1，读取超时 3600 秒，启用目标服务器错误页面以保留 OAuth 401，勿强制 WebSocket 升级 |

在 DSM 证书设置中为该规则指定泛域名证书。路由器只将外部 TCP 29543 转至 NAS 的 29543，Windows 的 18765 不做公网映射。确认域名、证书链和两条发现路径后再绑定。

**禁缓冲依据**　Windows x64 回环实测官方 v2.11.5 原版在 `POST /mcp` 的 401、已授权 initialize / tools/list / tools/call 的 200，以及已授权 `GET /mcp` 的 SSE 200 都缺少该头。加上 `no-buffer-proxy.mjs` 后以上响应均有 `X-Accel-Buffering: no`。这是上游响应头，无需在 DSM 中添加请求头或部署 Docker Nginx。[Nginx 默认据此关闭响应缓冲](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)，前提是未配置忽略该头。Nginx 可能消耗该头，公网端需按实际首块到达时间验收。DSM 和公网尚未实测。

### 可选的手工 Nginx 配置

仅供已有独立 Nginx 的环境使用。不要与 DSM 规则重复占用同一入口。

```nginx
server {
    listen 29543 ssl;
    server_name mcp.alaya.myds.me;
    ssl_certificate     <证书链路径>;
    ssl_certificate_key <私钥路径>;
    access_log off;

    location / {
        proxy_pass http://192.168.49.9:18765;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

## ChatGPT 与 Dot 实测

1. 从外部检查上述两个发现路径，确认 `resource` 指向带正确端口的公网 `/mcp`，`authorization_servers` 与 `issuer` 一致。未登录访问 `/mcp` 应收到 401，不能跳到 DSM 登录页。
2. 按 [OpenAI 接入说明](https://developers.openai.com/plugins/deploy/connect-chatgpt) 在 ChatGPT 网页端 Plugins 的加号菜单中选 **Add custom MCP server**，填 `https://mcp.alaya.myds.me:29543/mcp`，选 OAuth。核对域名、回调和只读范围，仅在代理登录页输入口令，授权后检查工具列表只有 `workspace_overview`。
3. 先文字点名插件查询，再在 [Dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) 选择该连接，用语音问「帮我播报本机和 Mac 有哪些待处理的事」，再问「只说本机」。对照工作间与审计记录，确认有新调用、计数正确、离线待办为未知、没有朗读 Markdown 或长 ID。若账号没有添加或选用入口，记录具体限制。**Pro 账号和 Dot 语音可用性待实机确认**，见[账号权限说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。
4. 工具默认并发读取 `workspace.overview.brief` 和 `workspace.links`（固定 `operation: read`）。`includePeers: false` 跳过对端。链接失败仍返回本机，离线或未收到报告的对端 `pending: null`。授权会让客户端看到项目名、短摘要和共享的对端标题，请先确认分享范围。

## 停止、换口令和验证

- 前台 **Ctrl+C** 停止。重新启动会换随机口令，已有令牌可能仍有效。需要全部失效时，先停止代理，断开 ChatGPT 连接，将 `$env:USERPROFILE\.agentboat\dot-mcp-proxy` 整个目录改名隔离，再重启并重新绑定。新目录会生成新密钥和数据库。旧目录含敏感材料，妥善保管或确认后删除，勿恢复。停用时撤销 NAS 反代和专用规则 `Remove-NetFirewallRule -Name AgentBoatDotMcp`。
- 本机审计在 `~\.agentboat\dot-mcp-audit.jsonl`，超过 5 MiB 轮转至 `.1`。仅记录固定事件、工具、时间、耗时和结果，不记录参数、响应或凭据。创建权限为目录 0700、文件 0600，Windows 以用户目录 ACL 为准。代理 OAuth 日志由代理独立管理。
- Windows 离线回归用 `node --test bridge/dot-mcp/stdio-server.test.mjs`。测试通过临时工作间和回环接口验证真实子进程，不依赖已安装的代理、外网或正在运行的 Orca。
