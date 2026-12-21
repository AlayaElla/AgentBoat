# AgentBoat

AgentBoat 汇总项目进展、决定和验收。Orca 负责会话通信和派工，AgentBoat 负责在原任务下保存用户决定、验收和成果。

## 1. 安装插件

Windows 和 macOS 使用相同的安装命令。准备好 Orca（Bot 接入建议 1.4.268 或更新版本）、已加入 PATH 的 Git 和独立 Node.js 22 或更新版本，并安装和登录要用的代理。启动 Orca 后，在终端运行：

```sh
orca plugin install AlayaElla/AgentBoat
```

命令默认选取最新发布的版本。指定版本时用 `AlayaElla/AgentBoat@vX.Y.Z`。

核对插件 ID `alayaella.agentboat`、来源 `AlayaElla/AgentBoat` 和 Orca 回执中的权限，按回执批准。点底部状态栏的「工作间」。

## 2. 添加 Bot 并绑定主 agent

在 Orca 左侧 **Bots** 点 **＋ → New bot → Start from scratch**，确认运行在本机并选好代理。也可以使用已有的本机 Bot。若左侧没有 Bots，在 Orca 的 **Settings → Bots** 启用。

打开 **工作间 → 设置 → 主 agent → bot**，选 Bot 和代理。首次设置有缺项时，核对页面列出的路径，点 **完成首次设置并设为主 bot**。设置已就绪时，点 **设为主 bot**。刚创建的 Bot 可以点「刷新」加载。

首次设置会备份配置、安装角色技能并登记 hooks。按[工作间设置](workspace/README.md)核对所用代理的 hooks。回到工作间，等接管完成后在「绑定详情」核对会话和 **Run**。

## 3. 开始协作

打开 Orca 中本次绑定的 Bot 接管对话，告诉它项目完整路径和第一件事。已有项目也可以在该项目的主会话说「开启项目协作」，等它绑定后交代任务。

工作间转达原话，项目主会话在原 Run 用 Orca 派工。需要你选方向或验收成果时，打开「等你处理」里的原任务。验收返修沿用原卡，当前卡只显示该版提交关联的成果。

跨机协作在「工作间 → 设置 → 工作间连接」配对，并按需设置开放范围。飞书和 Hermes 在「工作间 → 设置 → 外部连接」添加。 [工作间连接](coordinator/LINKS.md) · [飞书](coordinator/FEISHU.md) · [Hermes](coordinator/HERMES.md)

当前操作以本指南和已安装的角色技能为准。仓库里 `docs/deliveries/` 的文件记录各次验收时的情况。

## 命令行设置与排查

也可打开一次「工作间」后，在对应 Orca 用户环境的终端运行 `setup.mjs`。核对路径后输入 `yes`。使用自定义 Orca 配置时，将 `ORCA_USER_DATA_PATH` 指向该配置的数据目录。

**Windows PowerShell**

```powershell
$orcaData = if ($env:ORCA_USER_DATA_PATH) { $env:ORCA_USER_DATA_PATH } else { Join-Path $env:APPDATA orca }
$entry = Join-Path $orcaData 'agentboat-current'
node (Join-Path $entry 'setup.mjs')
```

**macOS**

```sh
orca_data="$HOME/Library/Application Support/orca"
entry="${ORCA_USER_DATA_PATH:-$orca_data}/agentboat-current"
node "$entry/setup.mjs"
```

Codex 用户目录缺省为 `~/.codex`。使用自定义 `CODEX_HOME` 时，在「工作间 → 设置 → 主 agent → 高级选项」填入完整绝对路径，保存后核对预览。命令行入口读取终端的 `CODEX_HOME`。备份和写入记录位于 `~/.agentboat/backups/setup-*`。如果提示同名内容归属未知或属于另一 Orca 配置，先核对报出的路径，再重新预览。

## 升级

```sh
orca plugin update alayaella.agentboat
```

有新权限时按 Orca 回执审核。Git 安装按上述命令更新。本地文件夹安装用对应的新版目录再次安装。插件启动时为当前 Orca 配置更新 `agentboat-current`。命令行和 hooks 通过此入口读取当前版本。入口报冲突时先核对属主和路径。

升级会自动刷新归属当前 Orca 配置的 skill，开启新会话即可加载。收到 hooks 变化提醒时，打开「工作间 → 设置 → 主 agent」，核对路径后点「确认修复」。用 Codex 时，再按页面提示核对 `/hooks`。

## 维护

```sh
npm --prefix coordinator ci
node coordinator/scripts/release.mjs vX.Y.Z <仓库外尚不存在的目录>
```

脚本先跑类型检查和测试，再构建独立的发布目录，验证两种 hooks 的首次设置和 Orca 清单，并生成包含插件产物的 Git 提交和版本 tag。审核后可推送脚本打印的单个 tag。每个版本只发布一次，新版本使用新的 tag。
