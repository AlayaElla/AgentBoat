# Codex 外层 submit 回执配对

基线：`561c563`。修改位于独立 child 分支 `AlayaElla/codex-stop-functions-exec`，范围为 `workspace/harness/hook.mjs`、`hook.test.mjs` 和本报告。

## 真实结构与只读证据

只读抽取 `<CODEX_HOME>/sessions/2026/11/28/rollout-…bdd8.jsonl` 的代表行。读取时文件约 3,986,703 bytes；未保存原始行、私人正文、完整本机路径或凭据。下表大小为 JSONL 行的 UTF-8 bytes，不含换行；块大小为 text 字符数。

| 行号 | 操作与结构 | 调用／结果 bytes | 结果块字符数 |
| --- | --- | --- | --- |
| 556 → 560 | 一次 literal `apply_patch` 后，一次 `exec_command` submit | 13056 / 1471 | 47 / 2 / 713 |
| 610 → 613 | 单次 `exec_command` submit | 867 / 1440 | 47 / 715 |
| 716 → 719 | 单次 `exec_command` read | 779 / 1412 | 47 / 587 |
| 725 → 729 | patch 后 orchestration send，结果没有 submission | 3071 / 892 | 47 / 2 / 197 |

四组都是 `response_item`，调用 payload 为 `custom_tool_call`，`name=exec`、`status=completed`、没有 namespace，结果为同 `call_id` 的 `custom_tool_call_output`。结果 `output` 是 `input_text` 块数组，第一块为 `Script completed / Wall time / Output` 宿主头；patch 的输出单独占 `{}` 块，shell 的输出随后单独占一块。725 → 729 经实际核对属于 send；真实 read 代表是 716 → 719。

实际 submit 使用 `text((await tools.exec_command({cmd:<字符串>,"workdir":<字符串>,"max_output_tokens":<数字>})).output);`。556 的前缀另有 `text(await tools.apply_patch(<JSON 字符串>));`。这两种原始输入均在内存中核对，未执行其 JS、patch 或 shell。

两组成功回执完整包含 `submission`、`ok:true`、`result.pluginKey=alayaella.agentboat`、`result.name=project.agent`、`result.result.project`。普通 submission 没有 runId，绑定 Run 在 `result.result.project.runId`；projectId、revision、submittedAt 已核对。调用只转发 shell 的 `.output`，原始结果没有显式 exit_code，不能把外层 completed 当作 shell 成功。

## 最小修法

`codexRow` 增加一个逐转录的 call_id Map，由唯一调用方 `stopBlocker` 传入。只认上述固定 literal wrapper，以及可选的一次先行 literal patch；用 JSON.parse 读取字面参数，复用现有 shell 分词与 `nodeAllowed`，要求命令是可信 AgentBoat client 的单次 `node … submit …`。不执行 JS，不增加通用代码解析器，也不从其他嵌套工具的输出寻找凭证。

结果必须经过同 call_id、正确结果种类、无错误、完成宿主头、预期块数量／顺序、完整 JSON 回执的校验。项目、持久化项目引用、revision、绑定 Run、AgentBoat 插件及操作、请求和任务标识、提交时刻均校验后，才归一化到原有 shell 结果处理；显式错误和非零 exit_code 拒绝。来源无法核对、混合任意 JS、其他客户端或操作、截断回执、null 块均拒绝。外层调用的同一 call_id 不能借 direct `function_call_output` 绕过校验，也不能在失败后回退到它。

原 direct `exec_command` / `shell_command` 路径、项目角色登记、授权逻辑和 `reportSubmitted` 时序规则保留。成功回执仍只能消除其 submittedAt 覆盖的已有 report，后续 report 继续待登记。先行 patch 的结果只核对占位，不作为 submit 回执。

## 验证

- 原版本复现：先加入隔离 fixture，运行 `node --test workspace/harness/hook.test.mjs`，在 `actual single-shell wrapper and complete persisted receipt` 断言失败：实际 `block`，期望放行；旧 hook 忽略这类外层调用。
- 修后：相同命令 PASS，1 个现有测试用例内的全部旧断言与新增回放均通过，最后一轮约 30.8 秒。新增回放使用临时角色表、临时转录及虚构项目／Run／请求／路径，覆盖单 shell、patch 后 shell、不可核对来源、其他工具、错误与非零退出、畸形块、不同结果种类、不同项目／Run／revision／插件／操作、缺失持久化回执、提交早于 report、回执之后又收到 report。没有调用真正的 submit。
- 真实样本只读对比：在 VM 中装载基线和候选的生产 `codexRow`，仅将路径依赖绑定到当前正式安装入口以保留真实 client 来源核验，移除顶层 `run()` 启动；原始行仅驻留内存。基线对 556 → 560、610 → 613 均不识别，候选对两组调用与结果均识别；716 → 719 read 和 725 → 729 send 修前修后均拒绝。此项验证归一化，不宣称对原始完整转录执行了 Stop 验收。
- `git diff --check` PASS。安装打包脚本已只读确认会复制 `workspace/harness/hook.mjs`；没有其他调用方、配置或导出需要修改。

## 生效与边界

本交付只有源码与隔离验证，未安装、发布、重载或修改正式插件目录；没有重复 Ringdale submit，也未改 Ringdale 代码、资源、存档、任务、原转录或在途执行。原验收版次和成果数量来自派工前已完成的只读核对，本 worker 未重新操作业务状态。

正式生效需要把此提交纳入正常 AgentBoat 发布包，经 Orca 正常安装／更新并激活该版本，核对实际 Codex Stop hook 指向包含新实现的正式包。若现有 hook 仍指向旧版本，按正式包的 `setup.mjs` 预览和更新；若 Codex 要求信任新的 hook 命令，在 `/hooks` 完成信任，再检查运行中的入口。不能直接把此 child 目录或手工改过的安装文件当正式交付。

未跑全套构建、浏览器或桌面验收，也未做正式安装后的真实 Stop 验收。本次有意只接受已核对的两种固定 wrapper；其他 JS 编排形式会继续拦截，新增形式应先取得真实结构并补充隔离 fixture。真实 `.output` 路径无法提供被省略的退出码，成功依据是精确的可信 shell 调用与完整持久化成功回执。
