# 同机普通转话精简交付

项目 `93c839403e97c950673b9923`，原事项 `orca-native-communication-analysis`，Run `run_c5b0d182ffd6`。基于 `32bf4d2`，分支 `AlayaElla/native-local-mail`。验证宿主为本机 Orca 1.4.287；本次未安装、发布或代录用户验收。

## 已实现

| 删除的冗余 | 最终行为 | 证据 | 仍依赖的宿主能力 |
| --- | --- | --- | --- |
| 已绑定普通转话的 Delivery 正文副本及 pending/sending/sent 状态账本 | 先保存唯一 SourceEvent，以 `nativeMail.runId` 认领一次发送，直接发一封原生 handoff；收件证明保存到来源 | `native-mail.test.ts`：并发相同请求一次发送、两次项目写入、零 outbox 行 | `send --to run:… --type handoff --thread-id … --full`、原生持久收件与唤醒 |
| 每封普通原生转话的完整角色长提示 | 只发项目 ID、来源编号、发送者和原话；角色规则来自既有技能与角色卡 | 同一夹具正文 1,649 → 221 字节；原文逐字保留 | 已绑定会话的角色卡/技能，原生 mail-notice |
| 原生 ask 后再次唤醒同一项目的提醒 | 原生 ask 负责唤醒；未答问题保留查询，超过原 questionWait 加 escalationWait 后只向工作间升级一次 | `coordinator.test.ts`：零二次项目通知、一次升级、原线程回复后清除 | 原生 ask/reply、Run inbox、可信 task/dispatch 状态 |

每条来源的稳定编号仍为 `workspace-agent:sha256([projectId, requestId])`。原 Run、请求指纹和原话保留，`submit.sourceIds` 直接关联原任务；原生消息的 thread 指向该来源编号。紧凑和完整消息回执均包含 `nativeMail`，CLI 保留收件信息和 `uncertain`。

## 可靠性与兼容

- 只有新 `nativeMail` 发送要求完整 `msg` 回执：消息编号、插件来源、Run、收件地址、线程、类型、标题及完整正文全部匹配。旧通知和旧队列仍使用原 status、角色正文及 mutation 回执，保留清单最低版本 1.4.261 的既有适配语义；未在该旧版本进行实机复验。
- 初始未绑定、接管中、主备切换中、旧队列 pending/sending、用户决定转达仍走原有路径。已有 uncertain 只限制原消息重发，不阻挡后续新请求直发。
- 先落盘的来源就是一次性发送认领。崩溃发生在发送前或发送后但收件证明未落盘时，来源保留为待核实；同请求重试只读原 Run 收件，绝不重新 send。宿主返回的请求 UUID 会保存用于查证，不生成业务 retry-request。
- 收件核实只接受唯一且全文一致的原生消息。空收件窗口、重复命中、错误来源、错误线程、正文截断或读取失败都保持 uncertain。更换 Run 后仍查原 Run，来源不会迁到新 Run。
- 未核实来源在归档时固定保留；已归档来源的请求回执按原来源恢复到本次返回值。原话后来关联任务时，收件匹配仍使用发送时的固定正文。
- 原生未读 handoff 和当前 Run 未核实来源参与备用接管积压检查；已核实且已读、尚未关联任务的历史来源不算额外积压。收件 UTC 时间沿用原邮件解析规则。
- 额度接管同时识别旧队列原正文、追加角色的正文及新原生短正文的哈希，仍只核对对应 Run、插件来源和当前失败轮次。
- 同项目消息与旧 flush 共用既有串行锁，保持一次认领和投递次序。来源写入与宿主收件之间没有跨进程事务；结果不明保留查证，安全性优先。

## 原生能力边界与保留职责

本机 `agent-context` 的公开 send 提供 `--retry-request`，其 UUID 必须来自宿主原请求；没有可自行指定的业务请求键。`inbox` 没有分页，仅能读取有界窗口。因此不能删除来源去重凭证，不能把“查不到”视为未投递，也不能自动补发。若原消息已超出收件窗口且缺少可核对的宿主回执，需要主会话从原 Run/请求记录继续核实。

已只读核对原 Run 中现有插件消息，`from_handle=plugin:alayaella.agentboat`、`to_handle=run:run_c5b0d182ffd6` 与 `run_id` 一致。新原生路径的收件校验、重试与成本由隔离夹具验证，没有向真实项目发送测试工作消息。

原生 `worker_done` 完成 Orca Task 并唤醒协调者；它不代表 AgentBoat 成果、验收或决定已经登记。后台仍核验可信完成回执、执行归属及已有提交，提醒未登记成果并保留逾期升级。业务决定的原 ask、卡片和用户原话关联，以及已完成回报接管继续保留。

轮询同时承担未登记成果核对、Run 积压和主备恢复。公开插件接口尚无可替代这些职责的“已登记且可重放”业务事件，因此保留轮询。本轮删除的是 ask 后重复项目唤醒，不是登记与接管检查。

## 两个 dirty hook 文件的兼容边界

本轮没有修改 `D:/AIGroup/AgentBoat/workspace/harness/hook.mjs` 和 `hook.test.mjs` 的既有未提交更改。

Stop hook 的职责是会话停止前确认收到的 worker_done 已登记、业务问题已关联决定、需主人操作的问题已回复或进入原事项。原生唤醒和 Orca Task 的 completed 状态不能证明这些业务事实，因此当前仍有独特作用。新原生普通 handoff 不改变现有 submit 回执格式。

主工作树现有 dirty 修改扩展了 Codex 字面命令来源解析：除了直接输出 shell 结果，也识别 `const r=await tools.exec_command({cmd:"字面命令",max_output_tokens:1600});text(r.output);`；仍要求输出同一变量，且中间没有第二条 shell 调用。它影响 submit 的转录来源证明，不是原生收件唤醒，不能随提醒删除。

最小后续方案是原样保留这两处修改和 submit 来源核验，仅在宿主提供能关联原回报、业务事项与成功登记的可靠凭据后，替换对应转录判断；不需要新增 Stop hook 发送或再做一套提醒。

## 验证

类型检查 `node node_modules/typescript/bin/tsc --noEmit -p .`、worker esbuild bundle 和 `git diff --check` 通过。按 `scripts/test-local.mjs` 现有 esbuild 设置编译后运行直接相关案例，共 17 项通过：

| 范围 | 案例数 | 代表内容 |
| --- | --- | --- |
| native-mail | 4 | 普通成本/并发重试、重启换主/归档/后续请求、旧在途/未绑定、严格收件核对/旧 mutation/UTC 未读 |
| coordinator 既有相关案例 | 6 | ask 唤醒精简、回报登记升级、用户返修、业务决定、旧消息去重、重启不明 |
| backup-lead | 5 | Codex 原 Run 接管交回、旧正文额度接管、新原生正文额度接管、不明原生积压、旧不明换 Run |
| cli-projection | 1 | 紧凑回执、旧队列去重及旧完整接口 |
| client release-layout | 1 | 原生收件和 uncertain 透传、旧 worker 回退 |

普通样例的一次原生发送对应两次项目落盘，来源文本一份，outbox 零行；旧队列保持原有三次状态写入。221/1,649 字节是相同原话的实际正文计数，不是生产延迟或 token 计费测量。

没有跑全套测试；没有安装、发布、操控桌面或执行用户验收。真实新路径的收件至开工延迟和生产重启由项目主会话按原事项验收。
