# AgentBoat × Dot 只读桥接

独立进程复用 AgentBoat 已有的本机只读接口，不改插件、不装 npm 包。只提供 `workspace_overview`，没有写入、终端或文件工具。

```text
ChatGPT / Dot → https://alaya.myds.me:<HTTPS端口>/mcp
  → 群晖 Nginx（终止 TLS，透传整个站点）
  → Tailscale → Windows 100.86.200.99:18765
  → mcp-auth-proxy（OAuth、DCR、PKCE、Streamable HTTP）
  → stdio → Node.js → installedRequest → Orca 工作间
```

**公网 HTTPS 端口待 NAS 管理方确认**。下文的 `<HTTPS端口>`、`<NAS的Tailscale地址>` 和证书路径都需替换。Windows 默认仅绑定回环，脚本不配置 NAS、防火墙、端口转发或 Funnel。

## Windows 快速开始

使用 Windows x64、PowerShell 5.1 或 7、Node.js 22+，在仓库根目录打开终端。先启用 AgentBoat 并打开 Orca 工作间面板。

```powershell
$start = '.\bridge\dot-mcp\start-bridge.ps1'
# 仅预演，不下载、不启动。此处不带端口只用于展示命令。
& $start -ExternalUrl https://alaya.myds.me -InstallProxy -DryRun

# 本机回环自测。example.invalid 只用于生成发现地址，不访问该域名。
& $start -ExternalUrl https://example.invalid -InstallProxy
```

另开终端执行 `curl.exe -i http://127.0.0.1:18765/mcp`，应返回 401 和带 `resource_metadata` 的挑战。检查 `/.well-known/oauth-protected-resource/mcp` 和 `/.well-known/oauth-authorization-server` 应返回 JSON。按 **Ctrl+C** 停止本机自测，再切换到正式基址。正式使用前按文末方法重置自测状态。

- `-ExternalUrl`（别名 `-PublicUrl`）优先于 `EXTERNAL_URL`，必须是 HTTPS 根地址，不填 `/mcp`。外部端口与本机 `-Port` 独立。
- `-ListenHost` 优先于 `DOT_MCP_LISTEN_HOST`，默认 `127.0.0.1`。仅接受回环或 `100.64.0.0/10` 范围的 IPv4，联调时核对确实属于本机 Tailscale 网卡。
- 首次 `-InstallProxy` 从 [v2.11.5 官方 Release](https://github.com/sigbit/mcp-auth-proxy/releases/tag/v2.11.5) 下载 `mcp-auth-proxy-windows-amd64.exe`，校验脚本固定的 SHA-256 后安装为 `~\.agentboat\bin\mcp-auth-proxy.exe`。后续启动仍会校验。
- 默认每次启动随机生成 24 字节口令，在终端显示一次，本次进程内可重复登录。也可传 `-Password $secret`，请用安全输入取得变量，避免明文写入历史。口令经子进程环境提供，勿转发终端记录或环境转储。
- [官方说明](https://github.com/sigbit/mcp-auth-proxy/blob/v2.11.5/README.md)和[实现](https://github.com/sigbit/mcp-auth-proxy/blob/v2.11.5/pkg/backend/proxy.go)确认 `-- node ...` 直接托管 stdio 并提供无状态 Streamable HTTP `/mcp`，无需 supergateway。Windows 实测参数为 `--no-auto-tls --listen 127.0.0.1:18765 --external-url <基址> --data-path <目录>`，关闭自动 TLS 用 `--no-auto-tls`，没有 `--no-tls`。脚本设置 `--refresh-token-grace-period 0s`，认证和令牌策略由代理管理。

## 群晖反代清单

1. 给 `alaya.myds.me` 分配独立 HTTPS 端口、有效证书和对应入口。保留根路径，避免子路径破坏 RFC 9728/8414 发现与 OAuth 回调。只发布 NAS 的 HTTPS 入口，Windows 的 18765 不做公网端口映射。
2. 确认 NAS 能通过 Tailscale 访问 Windows。联调获准后，在管理员 PowerShell 核对下方网卡别名与 NAS 源 IP，确认默认入站阻止、没有更宽的既有放行规则。仅允许 NAS 从 Tailscale 网卡进入该本机地址与端口，避免在系统弹窗中放行所有网络。[防火墙规则说明](https://learn.microsoft.com/powershell/module/netsecurity/new-netfirewallrule)

```powershell
Get-NetIPAddress -IPAddress 100.86.200.99 | Select-Object InterfaceAlias,IPAddress
New-NetFirewallRule -Name AgentBoatDotMcp -DisplayName AgentBoatDotMcp -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 18765 -InterfaceAlias 'Tailscale' -LocalAddress 100.86.200.99 `
  -RemoteAddress '<NAS的Tailscale地址>' -Program "$env:USERPROFILE\.agentboat\bin\mcp-auth-proxy.exe"
```

3. 由 NAS 管理方在受管理的反代配置中应用以下模板。保留 `/.well-known/*`、`/.idp/*`、`/.auth/*`、`/mcp` 全部路径、查询参数、请求方法和认证头。关闭缓冲、缓存及带查询串的访问日志，建议在入口限制登录/注册频率。确认 Nginx 配置检查通过再加载。[Nginx 代理指令](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

```nginx
server {
    listen <HTTPS端口> ssl;
    server_name alaya.myds.me;
    ssl_certificate     <证书链路径>;
    ssl_certificate_key <私钥路径>;
    access_log off;

    location / {
        proxy_pass http://100.86.200.99:18765;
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

4. Windows 前台启动，替换占位符。若更改 `-Port`，同步调整防火墙和 `proxy_pass`。首次联调先用 `-DryRun` 核对参数。

```powershell
$env:EXTERNAL_URL = 'https://alaya.myds.me:<HTTPS端口>'
$env:DOT_MCP_LISTEN_HOST = '100.86.200.99'
& .\bridge\dot-mcp\start-bridge.ps1 -Port 18765 -InstallProxy
```

## ChatGPT 与 Dot 实测

1. 从外部检查上述两个发现路径，确认 `resource` 指向带正确端口的公网 `/mcp`，`authorization_servers` 与 `issuer` 一致。未登录访问 `/mcp` 应收到 401，不能跳到 DSM 登录页。
2. 按 [OpenAI 接入说明](https://developers.openai.com/plugins/deploy/connect-chatgpt) 在 ChatGPT 网页端 Plugins 的加号菜单中选 **Add custom MCP server**，填 `https://alaya.myds.me:<HTTPS端口>/mcp`，选 OAuth。核对域名、回调和只读范围，仅在代理登录页输入口令，授权后检查工具列表只有 `workspace_overview`。
3. 先文字点名插件查询，再在 [Dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) 选择该连接，用语音问「帮我播报本机和 Mac 有哪些待处理的事」，再问「只说本机」。对照工作间与审计记录，确认有新调用、计数正确、离线待办为未知、没有朗读 Markdown 或长 ID。若账号没有添加或选用入口，记录具体限制。**Pro 账号和 Dot 语音可用性待实机确认**，见[账号权限说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。
4. 工具默认并发读取 `workspace.overview.brief` 和 `workspace.links`（固定 `operation: read`）。`includePeers: false` 跳过对端。链接失败仍返回本机，离线或未收到报告的对端 `pending: null`。授权会让客户端看到项目名、短摘要和共享的对端标题，请先确认分享范围。

## 停止、换口令和验证

- 前台 **Ctrl+C** 停止。重新启动会换随机口令，已有令牌可能仍有效。需要全部失效时，先停止代理，断开 ChatGPT 连接，将 `$env:USERPROFILE\.agentboat\dot-mcp-proxy` 整个目录改名隔离，再重启并重新绑定。新目录会生成新密钥和数据库。旧目录含敏感材料，妥善保管或确认后删除，勿恢复。停用时撤销 NAS 反代和专用规则 `Remove-NetFirewallRule -Name AgentBoatDotMcp`。
- 本机审计在 `~\.agentboat\dot-mcp-audit.jsonl`，超过 5 MiB 轮转至 `.1`。仅记录固定事件、工具、时间、耗时和结果，不记录参数、响应或凭据。创建权限为目录 0700、文件 0600，Windows 以用户目录 ACL 为准。代理 OAuth 日志由代理独立管理。
- Windows 离线回归用 `node --test bridge/dot-mcp/stdio-server.test.mjs`。测试通过临时工作间和回环接口验证真实子进程，不依赖已安装的代理、外网或正在运行的 Orca。
