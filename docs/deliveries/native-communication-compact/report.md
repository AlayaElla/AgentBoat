# 原生通信第一批精简

基线：`495e85a`；分支：`AlayaElla/native-communication-compact`。

## 改动

- Worker 新增三个短回执入口：单任务、短总览、普通转话。原面板和旧 CLI 入口保留。
- 任务裁剪移到 `cli-projection.mjs`，CLI 的旧 Worker 回落复用同一规则。普通及归档任务均保留引用成果、决定指纹和目标任务的完整反馈历史；`--full` 保留目标任务的全部成果与执行记录。
- 短总览复用可见项目、计数和问题/回报筛选，跳过执行者数组、连接目录和主会话详情的投影。
- 普通转话复用同一验证、落盘和投递队列，直接从已写入项目产生回执。未绑定时仍返回排队信息，由原 CLI 自动启动逻辑处理。
- 回落只接受 `plugin_request_failed` 加精确的“未知的 AgentBoat 请求”；发送内容与请求指纹不变，其他失败不会换入口重发。CLI 保留原回执的 `name`、`pluginKey`、`id` 等已有字段。
- 应主会话复核，将共享模块加入原发布复制清单，并用临时发布目录结构运行 CLI 冒烟；没有安装或发布。

## 对等测量

同一隔离项目夹具、同一份数据，比较保留的原全量入口与新短入口；查询均按完整桥 JSON 回执计算 UTF-8 字节。原入口确实触发 1 MiB 桥上限，新入口通过真实本机 HTTP 桥。

| 查询 | 原回执字节 | 新回执字节 |
| --- | ---: | ---: |
| 普通任务短读 | 1,253,393 | 1,916 |
| 普通任务 `--full` | 1,253,393 | 2,247 |
| 归档任务短读 | 1,253,427 | 1,950 |
| 归档任务 `--full` | 1,253,427 | 2,281 |
| 短总览 | 1,206,343 | 795 |

普通转话采用另一份等价绑定项目夹具，包含已有状态刷新，等待投递完成后计数：

| 项目 | 原入口 | 新入口 |
| --- | ---: | ---: |
| Worker 返回值字节 | 1,623 | 234 |
| 实际目录读取 | 4 | 4 |
| 回执额外工作区读取 | 1 | 0 |
| 可用代理读取 | 0 | 0 |
| Orca 发送 | 1 | 1 |
| 持久化状态 | pending → sending → sent | pending → sending → sent |

目录读取存在并发合并，本夹具没有测得次数下降；已去掉短转话路径上的 snapshot 调用。以上不是线上项目或主人提供的初始基线复测，也不推导线上耗时。

## 验证

- `tsc --noEmit -p coordinator` 和 `git diff --check` 通过。
- Worker 定向 8 项通过：新增大回执与转话两项，以及现有单任务、项目读取、归档恢复、总览、业务决定来源、消息队列测试。使用现有 `test-local.mjs` 的 esbuild alias/banner 打包 `cli-projection.test.ts`、`coordinator.test.ts`，按名称筛选执行。
- `node --test scripts/client.test.mjs scripts/cli-bridge.test.mjs`：11 项通过，包括旧 Worker 回落、发布目录 CLI、原回执字段、原决定回复及非未知路由不重发。
- `node --test --test-name-pattern='first message initializes|in-flight panel takeover|auto launch refuses|uncertain launch' workspace/workspace.test.mjs`：4 项通过，全部使用隔离假 CLI/主会话。
- 转话验证同请求只发送一次、目标 Run 正确、不同内容重用请求被拒、未登记项目注册后排队，以及不明投递保留 uncertain 且不自动重送。跨新旧入口重放使用相同请求证明。
- 短读对照原入口逐字段相等；包含归档反馈重组、引用成果、决定指纹、缺失任务、已移除项目及目录不可用时的原错误/缓存语义。查询不改原记录。

未跑全套测试、未构建或安装正式插件、未发布，也未操作真实会话、桌面、窗口或键鼠。用户验收由项目主会话在原任务登记。
