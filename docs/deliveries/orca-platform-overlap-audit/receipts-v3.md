# 回报证明与短回执返修

基线 `99a37655e8ba07fb55e8943d577ad161657a5528`，独立 child `AlayaElla/review-receipts-v3`。本交付处理复审第 1、4 项；正式更新与原验收由主会话办理。

同一业务任务的 `executions` 继续按派工合并，新增服务端维护的逐条 `submittedAt`。只有本次显式提交的 Run、Task、Dispatch、agent 对应记录更新时间，同一派工不能改身份。回报检查同时要求三项原生身份与提交时序匹配；普通进度保留旧执行记录的证明时间。调用方不再把累计执行记录当成本次确认清单。

可信旧任务继续用已保存的 `task.submittedAt` 核对升级前的回报。首次新版提交在任务时间推进前冻结各旧执行记录的原时间；没有可信旧时间的记录冻结为空时间，继续待核对，不取 `updatedAt`。归档读取、恢复和重启沿用同一规则，未删除原记录。

本次提交摘要附在现有 request 回执中，包含原 Run、revision、提交时间、任务状态、本次执行记录及本次关联的待答复原问题。原请求编号和输入指纹仍由原事务校验；归档索引保留完整凭证。重试返回原凭证，不借用任务后来更新的时间或执行记录。

普通 CLI submit 使用 `project.agent.submit`，Worker 仅返回项目引用、原绑定、单个请求的编号与指纹及一份提交摘要。CLI 仍核对输入指纹、项目、任务、Run、revision 和提交时间。`reply-decision` 使用 `project.decisionReply`，Worker 核对当前项目主会话及 Run，仅返回指定决定的已存答案、最后一条反馈与原问题身份；归档任务也只读保留的记录。客户端只读一次当前 Run，再用原生 reply 回送，继续核对原 Run、原问题、双方身份、正文、消息编号及 duplicate，冲突和未知结果仍返回错误，没有第二套通知队列。

MyKeyCap 已验证的旧成功回执仍可识别：保留基线的单次 literal shell、patch 后 shell，以及 `const r = await tools.exec_command(...); text(r.output);` 固定 wrapper；旧 `project.agent` 回执继续按完整项目、绑定、版本、请求、原生执行身份与时序校验。新增 `project.agent.submit` 回执走同一校验，执行记录有自身时间时优先使用它。错派工、早于回报、缺执行身份、失败、截断或其他工具的输出仍被已有定向断言拦截。

CLI、Worker 和 hook 应配套升级。新版 CLI 遇旧 Worker 缺接口会失败，不回退全项目读取或重发。旧 request 缺少新凭证时保留原数据并提示读回核对；可信历史转录本身不需要重写。旧客户端与旧 hook 同时保留时仍受旧实现限制，不能将局部升级作为修复生效的证据。

验证使用隔离 storage、临时目录和真实本机 HTTP bridge，没有向真实项目写测试数据。按 `scripts/test-local.mjs` 现有打包参数编译三个相关测试文件，再运行 `node --test .orca/coordinator.test.mjs .orca/submission-receipts.test.mjs .orca/cli-projection.test.mjs scripts/client.test.mjs ../workspace/harness/hook.test.mjs`：73/73 通过；`npm run typecheck` 与 `git diff --check` 通过。

新增代表断言覆盖同任务 A 回报后 B 普通进度、仅显式确认 A、错 Run/Task/Dispatch、拒绝客户端指定证明时间、可信旧证明冻结、无时间旧数据、请求冲突和版本冲突、归档及重启后的原请求重试、旧凭证保留、指定决定及原业务答复、短接口配套升级、旧 wrapper 和执行时间优先级。原生业务问题关联、卡片/聊天答复和原生 reply 幂等与冲突测试继续通过。

十条有效任务的本轮夹具，完整读取回执 144,442 bytes，普通 submit 的 Worker bridge 回执 735 bytes，决定回送读取 367 bytes；两种短回执均未传任务列表。复审上一候选的十任务夹具为 147,323 bytes，夹具正文不同，本次数字是本轮同一数据集下的实测，未混作同一输入的差分。

未构建、安装或重载正式插件，未做正式包上的 MyKeyCap 原转录重放、真实业务消息、真实窗口、Mac 或对端连接验收。成果路径修复的 `submitTask` 第三参及 worker.ts 成果段由另一执行者交付，合流时须保留；本提交的变更集中在原提交段和回报/读回决定接口。
