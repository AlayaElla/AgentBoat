# client.mjs 命令速查

用技能标出的 `node "<入口>/coordinator/scripts/client.mjs" <命令>`。JSON 默认传 UTF-8 文件路径（可带 BOM），标 stdin 的从标准输入读。Orca 参数查对应命令 `--help`。

## 一步直绑与管理

主人在「主 agent」页选本机 Bot、新建或已有会话，项目页可新建、重开、换代理或模型、绑定已有在线会话。插件直接绑定 Run，收到交接无需再绑。工作间核 `main-read` 后读 `overview --brief`，项目用 `orca orchestration run-current` 和 `read <projectId>` 核绑定、恢复原任务。新 Bot 先在 Bot 对话用 `orca bot create --offer --name <名字> --purpose <用途>` 提请主人确认，再绑定。

以下四条仅限当前工作间主 agent 的绑定 Run。先核项目 ID 和工作区，已有主会话仅明确更换时加 `--replace`。解绑默认保留终端，明确要求关闭才加 `--close-terminal`。

- `project-lead-create <projectId> [--agent <id>] [--goal <text>] [--replace]` 新建并绑定。
- `project-lead-bind-existing <projectId> <handle> [--replace]` 使用 `project-lead <projectId>` 列出的在线会话，不能占用其他项目主会话或备用。
- `project-lead-unbind <projectId> [--close-terminal]` 清理主备绑定和旧告警，保留项目代码、任务和验收记录。
- `main-unbind --confirm [--close-terminal]` 仅按主人明确指令解绑工作间并清理 Bot 职责段。删除 Bot 本体由主人在 Orca 左侧 Bots 列表右键操作。

### 接管与兼容

- 仅宿主拒绝代建时，目标会话执行通知里的 `project-lead-bind --auto <projectId> <token>` 或 `main-bind --auto <token>` 一次，脚本创建并绑定本会话 Run。所有一次性凭据不存不转。
- 旧通知手动绑定用 stdin。用目标会话自己的协调 Run 和当前绑定版本。`project-lead-bind` 收 `{projectId,revision,requestId,runId,token}`（凭据有效 10 分钟），`main-bind` 收 `{revision,requestId,runId,token}`（首次可省 token，`--check` 仅检查）。手动 `main-bind` 正式绑定写 `CLAUDE.md` 和 `AGENTS.md`。`roleCardWarning` 表示已绑定，修复文件后按原请求重试。
- 额度不足按主人授权接管原 Run，工作间切换同一 Bot 的代理，项目备用平时待命。只按通知执行一次性命令。备用先读插件记录再 `lead-take` 接续收件箱和执行者。主用在探测后 10 分钟内用 `lead-ready` 确认能继续。已代管时待主用确认恢复，备用 `lead-handoff` 写明已做与剩余，主用 `lead-resume` 接回。

## 查询

- `projects` 列项目，排除工作间主 agent 自己的目录。`main-read` 查工作间绑定，`main-targets` 查可接管在线会话。
- `project-lead <projectId>` 查 `binding`、主备偏好 `leadAgents`、待接管状态与在线目标。
- `overview --brief` 返回 `{attention,questions,reports,projects:[{id,name,counts,revision,bound}]}`。`attention` 含待决定、待验收、受阻、返修。`questions` 是在途执行者近 24 小时发出、超过 10 分钟未答的问题。问题与回报先提醒项目主会话，超时再提醒工作间。`overview` 另含目录、绑定、执行记录数 `agents` 和连接。记录不证明在线。
- `read <projectId>` 查 `project` 的 ref、revision、runId、roles、任务状态、待验收与待决定编号、未关联消息前 120 字，`lead` 显示主备绑定。`--full` 读完整项目。
- `read <projectId> --task <taskId>` 返回 `{projectId,revision,task}`，含最近反馈、关联与最新成果及最近三条执行记录。加 `--full` 查全部可用记录。
- `read <projectId> --source <sourceId>` 返回 `{source}`，查留存原文、线程和发件身份。已结清转话按回执消息编号回 Orca 查原文。
- `connections`、`connection-read <名字>`、`connection-check <名字>`（只做无害查询）。

## 写入与回执

- 只用当前身份与真实绑定，禁伪造 caller 或 Run。`bind`、`submit`、本机 `feedback`、`hide`、`restore`、`delete` 自动带当前会话，显示和导航信息不能作为授权依据。`bind` 用 `{projectId,revision,requestId,runId}` 首次绑定或确认同一 Run，省略 `runId` 自动取当前 Run。其他普通写入不自动补 Run，触发主会话校验时按命令读取。
- 按命令带最新 `revision` 和唯一 `requestId`。超时、`uncertain` 或未取得回执时先按原编号读回，只用同一编号和完全相同的输入重放。版本冲突重读核对，插件不通如实报。
- 常规回执见 `result.result`。提交、本机反馈、项目消息、项目绑定与显隐操作返回最新 revision 和精简 project（ref、revision、runId）。`submit` 成功另在开头返回 `submission`，含 requestId、原提交时间、Run、revision 和本次执行记录。保留原始输出供 Stop hook 识别。

## 工作间转达与连接

- `message` 用 `{projectId,revision?,requestId,runId,text}`，runId 必须是工作间绑定 Run。来源为 workspace-agent，`nativeMail.messageId` 表示已收件。无主会话时 `queued` 表示已排队，脚本尝试自启，绑定后投递。`autoLaunch` 给状态、会话 handle、启动参数或失败原因。
- `project-lead-switch`（stdin）收 `{projectId,revision,mode,handle?,agent?}`，revision 取 `project-lead` 的 `binding.revision`。`existing` 选本项目在线 handle，`new` 默认 `leadAgents.primary`，也可从 `availableAgents` 指定。`cancel` 取消。原主会话不可用且备用稳定代管时，`promote` 或 `existing` 选在线备用转正，保留原 Run 与收件箱。另选或新开则优先直绑新 Run 并通知原 Run。代管期保存的备用偏好在转正或切换后生效。
- `hide`、`restore` 用 `{projectId,revision}`。`delete` 用 `{projectId,revision,confirm:projectId}`，有打开的终端或会话则拒绝。先导出记录（`exportPath`），只移除 Orca 登记，保留磁盘文件与 Git。
- `connection-send`（stdin）：`{name,runId,requestId,contextId?,text}`。同一事项沿用 contextId。
- `connection-reply`（stdin）：`{name,runId,id,requestId,text}`，id 是对方发来的 task.id。
- `feishu-reply`：`{runId,eventId,requestId,text}`，回到原消息所在的会话。
- `links-*`（工作间连接和主 agent 互发消息）：见入口目录下的 `coordinator/LINKS.md`。

## 项目提交

`submit <input.json>` 以验收为例。若看成果即拍板，改用下方待决定条目。

```json
{"projectId":"…","revision":1,"requestId":"唯一编号","task":{"id":"稳定编号","title":"…","goal":"…","phase":"ready","progress":"已完成内容和验证边界",
 "artifacts":[{"id":"delivery-v1","label":"成果","url":"本机绝对路径或 HTTP(S) 链接","version":"v1"}],
 "acceptance":[{"id":"check-layout","title":"首页布局","details":"## 核对\n\n- 打开窄窗口\n- 确认主按钮可见","summaryImage":"本机绝对路径或 HTTP(S) 链接","artifactIds":["delivery-v1"]}],
 "executions":[{"runId":"…","taskId":"…","dispatchId":"…","agent":"codex"}],"sourceIds":[]}}
```

- 新建必填 `id`、`title`、`goal`、`phase`。更新省略标题和目标则保留。`phase` 取 working、blocked、paused、ready、completed。先读原任务，`sourceIds` 用本项目 events 的 id，每个来源只关联一个任务。
- 先核已有待验收与待决定。仅等待已有事项用 `paused`，`progress` 写原任务、事项编号、版本和继续条件，原任务保持可处理。需主人独立操作才用 `blocked` 生成受阻项。
- `executions` 仅列本次确认派工或回报的真实 runId、taskId、dispatchId、agent。同派工沿用原身份，各自记录时间，纯进度省略。
- 一次提交多项只发一条工作间汇总。未绑定不发，后续不补发。

### 成果、验收与决定

- **同任务合并**。同主题连续追问、延伸调研、多阶段交付和返修沿用原 `task.id` 与 `acceptance[].id`，禁止逐次拆卡。成果和事项按 id 合并，省略条目保留。
- **待决定优先**。看成果即拍板时用 `"decisions":[{"id":"方向","question":"选哪个方案？","options":["甲","乙"],"artifactIds":["delivery-v1"]}]`。严禁同批成果并列挂「待决定」和「待验收」。确需分别处理放同一任务，由面板合并展示。问题改变用新决定 id。
- **唯一完整合稿**。同任务文档去重合成一份完整 HTML 或一份完整 Markdown，禁止并列交「1/2、2/2」或多份碎片。新版沿用 `label`、换 id、填 `version`。仅更名保留 id、url、version。
- **Markdown 正文**。`details`、`question`、`progress` 优先用小标题、分点、行内代码与换行（JSON 用 `\n`）。保留反馈 `note` 原文和换行。
- 验收逐项显式给齐本轮 `artifactIds`，数组整体替换。列出新版合稿和仍需复核的旧成果，移除旧文档与片段。提交后 `read <projectId> --task <taskId>` 核版本和清单。核对内容、配图或关联成果改变会开新版。`revision`、`status`、`history` 由插件维护，旧结论看记录，旧成果查详情或 `--full`。
- 决定的 `artifactIds` 选填，只引用本任务已登记且未过期的成果。保留阶段，用 `{"id":"原决定编号","artifactIds":["成果编号"]}` 单独更新关联，省略保留、`[]` 清除，问题、选项和答复方式不变。跨工作间打开需开放任务详情并允许代处理。
- 成果和摘要图可以引用项目外文件或软链接目标。只登记允许向已授权工作间或飞书接收方分享的文件。
- `acceptance[].summaryImage` 和 `decisions[].summaryImage` 仅存本机绝对路径或 HTTP(S) 链接，禁嵌入图片字节或混入 `artifacts`/`artifactIds`。面板有图时默认折叠文字。字段可选，配图时接口允许 `details` 为空，双轨交付仍须附精炼 `details`/`question`。按项目技能「漫画双轨交付」自由分镜构图，按模型选对应形象。Agent 间只用纯文字沟通。待决定配图改变会更新 `presentationRevision`。
- `acceptance` 或 `decisions` 用 `{"id":"旧项编号","discarded":true,"reason":"已由新版取代"}` 撤下待验收、需修改或待决定项。`artifacts` 用 `{"id":"成果编号","expired":true,"reason":"已失效"}` 标过期，原因选填。先处理或撤下待验收引用，更新、撤下或处理待决定引用，可同次提交。过期成果仅见详情和完整读取。

### 执行者的业务决定

- 仅主人业务取舍用 `orca orchestration ask --question "[业务决定] 问题和必要背景" --options "选项一,选项二"`。保留 `msg_…` 后结束本轮等原问题答复。权限、登录和连接授权走官方入口。
- 主会话用 `orca orchestration inbox --run <Run> --json --full` 核原问题、派工与原文，再读任务。沿用原决定 id，新事项用原 `msg_…` 作 id。`decisions` 条目加 `"orcaQuestionId":"msg_…"`，保留问题、选项、背景和关联成果。首次登记须与 `executions` 的 Run、Task、Dispatch 对应。
- 核 `submission.decisionQuestionIds` 后可在 `working` 或 `ready` 等答复。待决定期间固定成果版本。重复问题沿原卡，已有结论可用已存答案回复。
- 收反馈后读任务核决定、答案与备注。原 Run 当前主会话执行 `reply-decision <projectId> <taskId> <decisionId>`，由 Orca 原生 `reply` 回送，逐条核 `questionId`、`replyId`、`duplicate`。接管后由新协调者继续，旧 Run 问题交该 Run 当前协调者。答复冲突或回执不明查原 Run 邮件，Orca 拒绝更改答案。

## 代录主人结论

只代录主人明确结论，执行者不得代录。先 `read <projectId> --task <taskId>` 核来源、唯一事项和版本，再 `feedback <input.json>`。以下为普通批量反馈，聊天来源另见下节。

```json
{"projectId":"…","revision":3,"requestId":"唯一编号","items":[
 {"taskId":"…","kind":"decision","itemId":"…","answer":"明确答案","note":"用户原话、会话或消息编号、日期"},
 {"taskId":"…","kind":"acceptance","itemId":"…","itemRevision":1,"result":"passed","note":"…"}]}
```

- 版本不符、任务不在等验收、已处理或重复的条目会导致整批拒绝并标序号。普通本机反馈 `requestId` 可省，带上支持原样重放。只通知项目主会话一次。
- 验收用 `passed` 或 `changes_requested`，需修改必填意见。答复受阻用 `{"taskId":"任务编号","kind":"blocked","itemId":"任务编号","itemRevision":1,"note":"主人原话"}`。版本取 `blockedRevision`，旧记录缺省为 0，可补充答复。任务重交后按新状态与版本处理。
- 丢弃验收、决定或受阻用 `"result":"discarded"`，原因可写 `note`，决定省略 `answer`。
- 代处理已开放的对方项目，顶层加连接 `id`、对方 projectId、revision 和唯一 requestId。核逐项回执，从同步项目报告取最新版本，离线或未确认保留原请求编号核对。

### 聊天决定与返修

- 项目主会话带当前项目 `revision`、稳定 `requestId` 和顶层 `ownerSource`。直接收明确决定时用 `owner-messages` 查本机结构化聊天原话，填 `"ownerSource":{"messageId":"orca:…"}`。插件核输入者、时间和原话，原话写入备注。
- 工作间主 agent 收到明确决定，先 `owner-messages` 核原话，在 `message` 附 `"ownerDecision":{"messageId":"orca:…","taskId":"…","itemId":"…"}`。项目主会话按 `sourceId` 查来源，填 `"ownerSource":{"eventId":"workspace-agent:…"}`。执行者转来的决定用下节的 worker-user 事件。来源不明保留原卡。
- 聊天决定一次只交一项，填 `"kind":"decision"`、`taskId`、`itemId`、`"itemRevision":1`、任务读回的 `fingerprint` 和明确 `answer`。原 Orca 业务决定必须核来源和版本。
- 直接收到在审返修时用 `"ownerSource":{"messageId":"本会话可核对的消息编号或时间"}`，`note` 留原话。在原验收编号和原 `itemRevision` 先登记 `changes_requested`，确认写回再返修。旧消息不得覆盖新版本，返修后沿用验收编号。

### 执行者转达反馈

- 在途本机结构化聊天用 `orca orchestration worker-read --dispatch <dispatchId> --source transcript --json --full` 找用户完整文本的 `id`。调用 `worker-feedback <input.json>`，内容为 `{"projectId":"…","projectTaskId":"…","taskId":"Orca Task","dispatchId":"Orca Dispatch","sourceId":"转录中的用户消息 ID"}`。
- 插件核派工身份、项目任务和输入者，从原记录转原话给当前主会话。`pending` 表示已入账，`uncertain` 表示通知待核对。重试保持原输入。终端转录、来源缺失或任务未关联时向主会话报缺项，请主人在那里指明。
- 主会话用 `read <projectId> --source <sourceId>` 核原话、会话、时间和派工。只代录已确认的原版本，填 `"ownerSource":{"eventId":"worker-user:…"}`。未送审或独立新要求用 `submit` 更新对应任务并关联 `sourceIds`。
