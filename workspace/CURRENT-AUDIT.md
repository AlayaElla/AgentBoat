# workspace 当前入口核查

项目 `93c839403e97c950673b9923`，项目任务 `project-tabs-current-deliverables`，Orca Task `task_9ae05d5b90ad`。
共同基线为 `c470e04`；本次只修改 `workspace/`。提交编号随执行回报提供。

## 已处理

| 位置 | 调用与证据 | 当前处理 |
| --- | --- | --- |
| `agent-launch.mjs:projectTemplate` | 基线 `legacyCode` 只有六个旧内置模板摘要，调用只在模板读取时隐式替换内容；模板仍由 `workspace.mjs` 和 `coordinator/src/worker.ts` 使用。 | 删除摘要、排序和版本映射。本机文件直接读取，缺少 `code` 文件时使用内置默认；不改本机模板文件。 |
| `workspace.mjs:startProjectLead`、`create` | `projects/auto`、`launchAttempted`、`launched` 在当前源码中已没有写入方，只剩旧启动检查。现行入口读取 `project.agent.read` 的绑定和 takeover，再调用 `project.lead`。 | 删除旧日志读取及字段检查。保留当前原生 waiting、uncertain、expired 和已绑定状态处理；立项只保留登记回执与当前阶段，未删除历史资料。 |
| `workspace.mjs:bridge` | 现行 `client.mjs` 的读取经 `installedRequest` 访问本机连接，不读取远端选择环境变量；真正的 Orca CLI 调用已有 `--environment local`。 | 删除读取前剥离 `ORCA_ENVIRONMENT`、`ORCA_PAIRING_CODE` 的旧绕行。 |
| `harness/hook.mjs:codexRow` | 客户端 `submit` 当前固定调用 `project.agent.submit`；hook 原来同时接受 `project.agent`。 | 只接受标准名称，并在两种外层输出测试中拒绝旧聚合名称。保留 `.output`、同变量赋值再输出、完整 exec 结果及先 patch 再 submit 的真实外层形态和原有来源校验。 |
| `configure-hermes.py:request` | 脚本仍调用 `client --workspace-request workspace.connections`，而当前 client 的该入口只允许 `project.settings`、`project.lead`。旧 shell 测试用假 client 接受旧命令，掩盖了实际断链。 | 复用当前入口的 `cli-bridge.mjs:installedRequest('workspace.connections', …)`，通过 stdin 传数据；API 拒绝即停止，不把凭据写入命令或输出。新增隔离的真实本机 bridge 测试并调整 shell fixture。 |

## 保留的现用边界

- `agentFlags`、`launchReceipt`、代理校验和主备默认逻辑仍有 `coordinator/src/runtime.ts`、`worker.ts`、`backup-lead.ts`、`links.ts` 调用，不是无主导出。
- `install.mjs` 的归属核验、并发锁、同目录替换、备份和中断恢复保护当前安装数据；`previewSetup`、`applySetup`、`refreshInstalledSkills` 均有现用调用，未删除。
- 两份角色 skill、Claude 链接及 Antigravity 副本仍由安装与刷新入口使用。项目 skill 的唯一源、摘要审核、受控副本和外来文件保护仍有业务用途，保留。
- Hermes 两个平台安装入口仍被发布清单包含；Windows 原生安装与 macOS profile attach 各有实际行为，不将平台差异当作兼容别名删除。
- 没有改动本机安装、用户模板、旧启动记录、项目绑定、长期记忆或其他独有业务文件。删除旧日志检查后，只有当前原生绑定和 takeover 约束启动；如真实环境有未归入原生状态的旧会话，合包前应由主会话核对。

## 验证

- `node --test workspace/workspace.test.mjs workspace/harness/hook.test.mjs`：17 项通过。代表例覆盖本机模板保留、原生接管复用与不确定状态防重、旧日志不参与启动、精确执行登记和多种 exec 外层回执；旧聚合提交回执被拒绝。
- 安装定向测试：`refresh backs up`、`refresh updates`、`refresh respects`、`hook drift`、`Node diagnosis`、`custom CODEX_HOME`、`installer renders`，7 项通过；只使用临时 home/profile。
- `node --test workspace/project-skills.test.mjs`：2 项通过，覆盖审核副本、用户修改保护及固定摘要协议。
- `node --test workspace/configure-hermes.test.mjs`：1 项通过。使用临时 home/profile、Python YAML fixture 和真实临时 HTTP bridge；验证拒绝时文件不变、成功保存、个人字段保留及输出不含生成凭据。
- 后续桥接精简的定向复查：模板、原生消息启动、身份与本机限制，加 Hermes API 共 4 项通过。
- Git Bash 的 `bash -n`、Python AST 解析及 `git diff --check` 通过。

未执行 macOS 安装脚本全流程、真实 Hermes 安装或网关、正式 hooks、模型会话、发布、真实数据迁移和项目验收；这些由主会话合包后统一处理。`rtk` 在本执行环境不可用，验证使用原生命令。
