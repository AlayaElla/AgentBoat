# 复审 #2：旧子工作树成果路径

基线：`99a37655e8ba07fb55e8943d577ad161657a5528`。本次仅处理成果路径，分支 `AlayaElla/review-artifacts-v3`；原验收、正式报告和发布由主会话办理。

## 修复

- 项目根目录继续取 Orca `project.list` 的正式路径。文件在该根之外时，按 Orca 本次 `workspace.list` 的 `projectId === repoId`、本机 host 和实际包含路径选原工作区；没有归属匹配时拒绝，不选择任意第一工作树，也不构造不存在的工作区。
- 本机打开、打开所在文件夹、归档成果和共享成果使用同一归属解析。浏览器标签仍进入当前 workspace；普通文件仍通过原 `editor.open` 入口，且仅允许在该文件所属的当前 workspace 打开。没有新增 `workspace.open` 调用。
- 新增成果及旧成果重命名也存在同样断层，现用本次 Orca 的项目 ref 验证路径后交给 `submitTask`。`store.register` 会保留旧的持久 ref，不能将其作为此次路径授权依据；未改写已有记录或迁移文件。
- 真实路径校验继续限定在选中的根内；共享读取对原始 canonical 字符串使用 `path.relative`，不再将 canonical 路径交给会 trim 的校验入口。保留既有根目录 alias 兼容和共享读取的普通文件、大小、inode 与读取后复核。

## 验证证据

`npm run typecheck` 通过。沿用 `scripts/test-local.mjs` 的 esbuild 和已安装 Orca 声明式测试运行时，在本 child 的 `.orca/run-artifact-tests.mjs` 只编译并选择 `coordinator.test.ts`、`links.test.ts` 中 `artifact|reveal` 的测试：11 项通过，0 项失败。`git diff --check` 通过。

代表用例使用真实临时正式根目录、相邻 child、真实文件及 junction，假 Orca 同时提供项目和工作区归属；先在 child 根打开，再把同一正式项目切换到正式根，覆盖 Markdown 内容、HTML、ZIP 原生编辑器参数、目录 reveal、归档、共享双向传输、登记及重命名。拒绝无工作区、其他 repo、其他 host、列表缺项且截断及 NBSP 相邻目录 junction 越界；断言项目显示根保持正式路径、缺失正式根 workspace 时保持空 selector，浏览器目标保持当前 workspace，且 `workspace.open` 调用数为零。

共享测试同时保留缓存、权限撤回、过期、读取中变化、大小限制和根目录 alias 的原断言；用例中移除 alias 的其他工作区后仍验证原有 canonical 文件兼容。

## 合并说明和边界

`worker.ts` 提交段仅有一处路径调用变化：将 `submitTask(p, input.task)` 替换为 `await submitArtifactTask(p, input.task, ref)`。合并时保留另一执行者对回报凭证和该段其余逻辑的修改；新的 helper 位于成果处理段。`store.ts` 仅扩展可接受的已核验成果根参数，默认调用行为保持原样。

未操作真实桌面、窗口、键鼠；浏览器和文件管理器入口通过隔离替身验证，未声称真实窗口验收。未运行全套回归、构建发布或修改原验收；未复验 Mac 和真实对端。登记继续沿用原来允许文件稍后生成的规则，真实文件和 symlink 检查发生在打开及共享读取时。Orca 已移除或无法核验归属的旧工作区仍会拒绝访问。
