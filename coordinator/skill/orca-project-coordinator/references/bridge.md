# client.mjs 命令

从 skill 标出的 AgentBoat 入口调用 `coordinator/scripts/client.mjs`。写命令的 JSON 放进文件（UTF-8，可带 BOM），文件路径作参数。标 stdin 的从标准输入读。回执在 `result.result`。提交任务、本机反馈、项目消息、绑定和显隐操作返回最新 revision 和精简的 project（ref、revision、runId）。`submit` 核对成功还会在开头返回 submission，直接保留原始输出供 Stop hook 识别。

## 备用接管

项目主会话额度不足时，由已配置的备用按主人授权接管原 Run。工作间通过同一 bot 的代理切换接回原 Run。收到接管通知时，以该通知的一次性命令为准。
备用平时待命。收到接管通知，先读插件记录，再在自己的会话执行通知中的 `lead-take`，接续原 Run 的收件箱和执行者。
主用能继续工作时，执行通知中的 `lead-ready`。接管前的探测在 10 分钟内确认。备用已接管时，主用确认恢复后，备用用 `lead-handoff` 写明已做和剩余事项，主用用 `lead-resume` 接回。

## 通用

- 写入要带读到的 revision 和唯一 requestId。
- 回执不明（uncertain、超时、「未取得回执」）时先读回核对；重放只用同一个 requestId 和完全相同的输入。版本冲突先重读。

## 读

- `projects`：项目列表，不含工作间主 agent 自己所在的目录。
- `overview`：读取绑定、待处理、项目和连接全量。attention 是待决定、待验收、受阻、返修；questions 是仍在执行的 Orca 执行者在最近 24 小时发出、超过 10 分钟未回复的问题。执行记录不代表 agent 在线。
- `overview --brief`：日常核对待办，返回 `{attention,questions,reports,projects:[{id,name,counts,revision,bound}]}`。questions 和 reports 是供管理员核对的项目 Run 邮件，插件先提醒项目主会话，再按超时情况提醒工作间主 agent。全量总览另有项目目录、执行记录数（agents）和连接设置。
- `read <projectId>` 返回项目摘要。project 含 Orca 当前 ref、revision、runId、roles、任务状态、待验收／待决定编号，以及未关联消息的前 120 个字符。lead 给出当前主备绑定。加 `--full` 读取完整项目。
- `read <projectId> --task <taskId>` 返回 `{projectId,revision,task}`，含最新反馈、验收和决定引用的成果，以及最近的成果与执行记录。加 `--full` 读取该任务的完整可用记录。任务不存在时返回错误。
- `read <projectId> --source <sourceId>` 按来源编号返回 `{source}`，含仍需保留的原文、线程和发件身份。已结清并由 Orca 保留原文的转话，凭回执中的消息编号回 Orca 核对。
- `project-lead <projectId>`：项目的主会话（`binding`）、主备启动偏好（`leadAgents`）、待接管状态和在线目标会话。
- `main-read`：工作间主 agent 的绑定；`main-targets`：可接管的在线会话。
- `connections`、`connection-read <名字>`、`connection-check <名字>`（只做无害查询）。

## 项目主 agent

- `bind`：`{projectId,revision,requestId,runId}`，用于首次绑定或确认同一个 Run。项目页新建、重开、换代理或模型、绑定已有在线会话时，插件直接绑定新 Run。收到交接后读 `read <projectId>`，无需再绑。
- 仅宿主拒绝代建时，目标会话执行通知中的 `project-lead-bind --auto <projectId> <token>` 或 `main-bind --auto <token>` 一次。脚本在本会话创建 Run 并绑定。凭据不落盘、不转发。以下旧接口供已有通知兼容。
- `project-lead-bind`（stdin）：`{projectId,revision,requestId,runId,token}`，接到接管请求的会话用。先创建自己的协调 Run，用 `read <projectId>` 取当前 revision，再绑定。凭据 10 分钟后失效。绑定后读取项目任务、执行记录和待处理项。
- `bind`、`submit`、`feedback`、`hide`、`restore`、`delete` 会自动带上当前 Orca 会话；仅 `bind` 省略 `runId` 时会自动取当前会话的 Run，其余普通写入只在显式传入 `runId`（或触发主会话 Run 校验的请求）时附带。Run 与项目绑定一致时，插件记下这个会话，用来显示 agent 类型和打开主会话所在的工作区，没有记录时显示「未知」。它只用于显示和导航，不是授权依据。

`submit`：

```json
{"projectId":"…","revision":1,"requestId":"唯一编号","task":{"id":"稳定编号","title":"…","goal":"…","phase":"ready","progress":"已完成内容和验证边界",
 "artifacts":[{"id":"delivery-v1","label":"成果","url":"项目内绝对路径或 HTTP(S) 链接","version":"v1"}],
 "acceptance":[{"id":"check-layout","title":"…","details":"精炼纯文字版：怎么核对、预期效果（配 summaryImage 时可精简或省略）","summaryImage":"可选：项目内绝对路径或 HTTP(S) 链接","artifactIds":["delivery-v1"]}],
 "decisions":[{"id":"…","question":"精炼纯文字版问题","summaryImage":"可选：项目内绝对路径或 HTTP(S) 链接","options":["…"],"artifactIds":["delivery-v1"]}],
 "executions":[{"runId":"…","taskId":"…","dispatchId":"…","agent":"codex"}],"sourceIds":[]}}
```

- 新建任务必填 id、title、goal、phase。更新同一 id 时，省略 title 或 goal 会保留原值。phase 取 working、blocked、paused、ready、completed。
- **同任务合并**。同一主题的连续追问、延伸调研、多阶段交付和返修必须沿用原 `task.id` 和原 `acceptance[].id`，禁止逐次新建验收卡。先读原任务，再补充 `sourceIds` 和进展。
- **待决定优先**。调研、方案或提案需要主人看完阶段成果就拍板下一步方向时，优先把成果挂在「待决定」的 `decisions[].artifactIds` 中，一次交付并确认方向。严禁为同一批成果并列创建「待决定」和「待验收」两张卡。确需分别验收成果和决定方向时，两项都放在同一任务内，由面板合并展示。
- **唯一完整合稿**。面向主人的同一任务文档或报告，须把原文、增补和修订真正整合为一份完整 HTML 或一份完整 Markdown。新版文档用新成果编号，在原验收项的 `artifactIds` 中替换旧文档及所有片段。禁止并列交付「1/2、2/2」或多份碎片，过程底稿可在项目目录归档。
- **Markdown 正文**。`details`、`question`、`progress` 优先用小标题、分点、行内代码和换行。JSON 字符串中用 `\n` 表示换行，例如 `"details":"## 核对\n\n- 打开网页\n- 确认标题"`。保留反馈 `note` 的原始换行。
- `blocked` 用于需要用户另做一次操作的任务，提交后会生成受阻项。提交前用 `read` 核对已有待验收和待决定。仅等待同一个事项的后续任务用 `paused`，例如 `{"id":"integrate-car","phase":"paused","progress":"等待原任务 car-render 的验收 check-render（第 1 版）通过后继续接入。"}`。等待决定时同样写明原任务和决定编号。原任务保持能处理该事项的阶段，独立的用户操作仍可单独提交 `blocked`。
- 任务中的 `artifacts`、`acceptance` 等按条目 id 合并，省略的条目保留。任务、验收和来源的编号保持不变。成果名称写清这是什么，新版本沿用名称、使用新 id，版本号写在 version。用原 id、url 和 version 可更正名称。问题变了用新的决定 id。登记执行者成果时，在对应任务的 executions 保留 Orca Run、任务和派工编号。
- `executions` 只列本次确认回报的执行者（`runId`、`taskId`、`dispatchId`、`agent`）。普通进度省略该字段。各执行者的登记时间独立保存，同一派工使用原身份。
- `submit` 回执含 requestId、原提交时间、Run、revision 和本次登记的执行记录。回执不明时按原编号读取；重放同一输入会返回原凭证。
- 验收逐项显式填写本轮需打开核对的完整 `artifactIds`。同一验收编号更新时，这个数组整体替换原关联，「等你处理」按这份清单展示。比如在 `artifacts` 登记 `delivery-v2` 后，用 `{"id":"check-layout","title":"首页布局","details":"核对窄窗口中的主按钮","artifactIds":["delivery-v2"]}` 更新原验收。确需一起复核的既有成果可列入同一数组。提交后用 `read <projectId> --task <taskId>` 核对当前版本和清单。
- 核对内容、`summaryImage` 或关联成果变化会开启新一版。验收的 `revision`、`status`、`history` 由插件维护。此前用户结论在任务详情的「记录」中可查。此前已登记的成果仍可从任务详情的「成果」或 `read <projectId> --task <taskId> --full` 找到。
- `acceptance[].summaryImage` 与 `decisions[].summaryImage` 为可选结果描述图，仅存项目内绝对路径或 HTTP(S) 链接引用（绝不嵌入图片字节，不混入 `artifacts`/`artifactIds`）。配图时面板按原图自然比例高度展示结果图并默认折叠 `details`/`question` 纯文字伴随版，点击预览弹窗支持点击空白处或按 Esc 关闭；`acceptance` 配有 `summaryImage` 时 `details` 可精简或为空。Agent 间读取 `read` / `overview` 直接使用纯文字版沟通。漫画按实际剧情自由选格数、构图与动作姿势（如单幅张力图、两格强对比、斜切破格或自由错落多格），避免连续撞版，拒绝呆板 PPT 均分网格，主角按当前主会话模型对应拟人形象绘制。修改待决定项的 `summaryImage` 会更新 `presentationRevision`。
- 决定的 `artifactIds` 选填，只能填写本任务已登记且未过期的成果编号。关联成果会在决定选项旁提供打开入口。给既有待决定项补关联时，保留任务阶段，`decisions` 只需提交 `{"id":"原决定编号","artifactIds":["成果编号"]}`。省略 `artifactIds` 保留原关联，传 `[]` 清除关联。问题、选项和答复方式沿用原记录。对方工作间需开放此项目的任务详情并允许代为处理，才能从同步的决定卡打开成果。
- 在 acceptance 或 decisions 中用 `{"id":"旧项编号","discarded":true,"reason":"已由新版取代"}` 撤下待验收、需要修改的验收项或待决定项。沿用同一验收编号提交有变化的核对内容或成果，会更新当前版本。插件保存最近一次反馈及当前事项关联的成果。
- 在 artifacts 中用 `{"id":"成果编号","expired":true,"reason":"已失效"}` 标为过期，原因选填。先撤下或处理引用它的待验收项，或更新、撤下、处理引用它的待决定项。可在同一次提交里更新或撤下。过期成果仅在任务详情和完整读取中保留。
- sourceIds 用本项目 events 的 id，一个来源只关联一个任务。
- 一次 submit 带出多条新事项时，插件只给工作间主 agent 发一条汇总通知。未绑定时不发，之后绑定也不补发。

### 执行者的业务决定

- 执行者确需主人做业务取舍时，用 `orca orchestration ask --question "[业务决定] 问题和必要背景" --options "选项一,选项二"` 寄给项目 Run。保留回执中的 `msg_…` 后结束本轮，等原问题答复。权限、登录及连接授权继续在对应的宿主或连接入口处理。
- 项目主会话用 `orca orchestration inbox --run <Run> --json --full` 核对原问题、派工和原文，再读项目任务。沿用已有的同一决定编号。新事项用原 `msg_…` 作为稳定决定编号。用 `submit` 在对应 `decisions` 条目加 `"orcaQuestionId":"msg_…"`，保留问题、选项、补充背景和关联成果。首次登记时，问题原来的 Run、Orca task 和 dispatch 要与任务的 `executions` 对应。任务处于 `working` 或 `ready`，持有这张决定卡即可等待答复。
- 成功的 `submission.decisionQuestionIds` 列出已关联的原问题。登记后可结束本轮，同一原问题重复登记沿用原卡。待决定期间固定展示的成果版本。已经有明确结论的同一决定可直接用已存答案回复新来的原问题。
- 收到反馈通知后，用 `read <projectId> --task <taskId>` 核对决定编号、已存结论和备注，再在原 Run 的当前项目主会话运行 `reply-decision <projectId> <taskId> <decisionId>`。它用原生 `orca orchestration reply` 回送答案和备注，并逐条返回 `questionId`、`replyId` 和 `duplicate`。同一 Run 接管后由新协调者继续。若问题属于旧 Run，由该 Run 当前协调者处理。出现不同的已有答复或回执不明时，读原 Run 邮件核对，更改答案会被 Orca 拒绝。

## 代录用户结论

先用 `read <projectId> --task <taskId>` 确认任务和验收的当前版本，再用 `feedback` 代录。

```json
{"projectId":"…","revision":3,"requestId":"唯一编号","items":[
 {"taskId":"…","kind":"decision","itemId":"…","answer":"明确答案","note":"用户原话、会话或消息编号、日期"},
 {"taskId":"…","kind":"acceptance","itemId":"…","itemRevision":1,"result":"passed","note":"…"}]}
```

- 整批先校验。任务不在等验收、版本不符、已处理或重复的条目，只要有一条，整批拒绝并标出序号。
- 验收用 `passed` 或 `changes_requested`，需要修改时必须写意见。丢弃验收或决定用 `"result":"discarded"`，原因选填在 `note`，决定省略 `answer`。
- 答复受阻项用 `{"taskId":"任务编号","kind":"blocked","itemId":"任务编号","itemRevision":1,"note":"主人原话"}`。itemRevision 取任务的 blockedRevision，旧记录省略该字段时取 0。可以继续补充；丢弃时加 `"result":"discarded"`，原因选填在 `note`。项目主会话重新提交任务后，按新状态和版本处理。
- requestId 可省略。带上时，原样重放不会重复写入。
- 代处理已开放的对方项目，在顶层加连接编号 `id`，并提供对方的 projectId、revision 和唯一 requestId。成功回执含逐项状态，对方的最新 revision 从同步后的项目报告读取。离线或回执未确认时保留原请求编号核对。
- 只给项目主 agent 发一条消息，后续由它跟进。

### 聊天里的明确决定

- 本机 Orca 结构化聊天用 `owner-messages` 读取本会话最近的用户原话和 `messageId`。核对原话明确指向当前项目、任务、决定与成果版本，再用 `feedback`，顶层填 `"ownerSource":{"messageId":"orca:…"}`。条目填 `kind: "decision"`、`taskId`、`itemId`、`itemRevision: 1`、`read --task` 给出的 `fingerprint` 和明确的 `answer`。请求带当前项目 `revision` 和稳定 `requestId`。插件重新核查 Orca 保存的输入者、时间和原话，原话写入反馈备注。
- 工作间主会话收到用户明确答复时，从自己的聊天用 `owner-messages` 核对原话，在 `message` 请求附 `"ownerDecision":{"messageId":"orca:…","taskId":"…","itemId":"…"}`。项目主会话查收 `sourceId`，在 `feedback` 顶层填 `"ownerSource":{"eventId":"workspace-agent:…"}`，核对同一事项和版本后代录。执行者直接收到的用户原话也可沿用 `worker-feedback` 的 `eventId`。来源不明时，保留原卡等待明确答复。

### 会话里的返修意见

- 项目主会话收到明确返修时，`read <projectId> --task <taskId>` 核对原任务、验收编号及原 `itemRevision`。用原版本的 `changes_requested` 先写反馈，留验收编号给返修后的 `submit`。直接收到时在反馈顶层填 `"ownerSource":{"messageId":"本会话可核对的消息编号或时间"}`，条目 `note` 填用户原话。
- 执行者在自己的在途 Orca 聊天里直接收到用户消息时，用 `orca orchestration worker-read --dispatch <dispatchId> --source transcript --json --full` 找到该条消息的 `id`。调用 `worker-feedback <input.json>`，文件内容为 `{"projectId":"…","projectTaskId":"…","taskId":"Orca Task","dispatchId":"Orca Dispatch","sourceId":"转录中的用户消息 ID"}`。插件核对派工身份、项目任务和 Orca 保存的输入者，从会话原记录读取原话并通知当前项目主会话。当前支持本机 Orca 结构化聊天的完整文本消息。终端转录、来源缺失或任务未关联时，把缺项告知主会话，请用户在那里指明。回执的 `pending` 表示原话已入账，`uncertain` 表示通知结果待核对。重试保持输入原样。
- 项目主会话收到执行者反馈通知后，用 `read <projectId> --source <sourceId>` 核对原话、会话、时间和派工。只代录自己确认的原验收版本，在反馈顶层填 `"ownerSource":{"eventId":"worker-user:…"}`。反馈保留原话和来源，旧消息不能覆盖发布于它之后的版本。未送审或独立新要求用 `submit` 更新相应任务，带上 `sourceIds`。
- 一次代录使用一个稳定的 `requestId` 和读到的项目 `revision`。回执不明时核对原事项和来源，用同一文件重试。确认版本冲突后重新核对关联和原验收版本，再用新读取的项目版本提交。

## 工作间主 agent

在「主 agent」页选择本机 Bot、新建会话或已有会话，首次设置和绑定一次完成。新 Bot 可先在 Bot 对话运行 `orca bot create --offer --name <名字> --purpose <用途>`，主人确认创建后再绑定。收到已绑定消息后读 `overview --brief`。

以下命令仅限当前工作间主 agent 的绑定 Run。先核对项目 ID，已有主会话仅明确更换时加 `--replace`。

- `project-lead-create <projectId> [--agent <id>] [--goal <text>] [--replace]` 新建并绑定。
- `project-lead-bind-existing <projectId> <handle> [--replace]` 使用 `project-lead <projectId>` 列出的在线会话，不能占用其他项目主会话或备用。
- `project-lead-unbind <projectId> [--close-terminal]` 清理主备绑定和旧告警，保留项目代码、任务和验收记录。
- `main-unbind --confirm [--close-terminal]` 仅按主人明确指令解绑工作间，清理 Bot 职责段。删除 Bot 本体需主人在 Orca 左侧 Bots 列表右键操作。两条解绑命令默认保留原终端。

兼容命令与消息

- `main-bind [--check]`（stdin）：`{revision,requestId,runId,token}`，首次绑定可省 token。`--check` 只核实、不生效；通过后重读 `main-read`，用最新 revision 和新的 requestId 正式绑定。绑定成功后在当前会话目录的 `CLAUDE.md` 和 `AGENTS.md` 写入技能入口。回执有 `roleCardWarning` 时绑定已生效，解决文件问题后用原请求重试。
- `message`：`{projectId,revision?,requestId,runId,text}`，runId 必须是已绑定的工作间主 agent Run。消息成为项目的 workspace-agent 来源。项目还没有主会话时，回执显示「项目还没有主会话，已排队」，脚本尝试自动开主会话，绑定后由插件投递；`autoLaunch` 给出状态、会话 handle 和启动参数，或没开成的原因。已排队的消息重试时保留原 requestId。
- `project-lead-switch`（stdin）：`{projectId,revision,mode,handle?,agent?}`，revision 取 `project-lead` 回执的 `binding.revision`。已有会话用 `mode:"existing"` 和该项目在线列表里的 handle。新开用 `mode:"new"`，省略 agent 时使用 `leadAgents.primary`，也可从 `availableAgents` 选择本次启动的代理。取消用 `mode:"cancel"`。
- 原主会话不可用、备用已稳定代管时，用 `mode:"promote"` 将当前在线备用转正，沿用原 Run 和收件箱。传入该备用 handle 的 `mode:"existing"` 也会转正。换成其他会话或新开主会话时，插件优先直绑新 Run，原 Run 收到切换通知。代管期间保存的备用偏好会在转正或切换后生效。
- `hide`、`restore`：`{projectId,revision}`。
- `delete`：`{projectId,revision,confirm:projectId}`。插件先导出记录（回执里有 exportPath）；有打开的终端或会话就拒绝。只从 Orca 移除登记，磁盘文件和 Git 保留。
- `connection-send`（stdin）：`{name,runId,requestId,contextId?,text}`。同一事项沿用 contextId。
- `connection-reply`（stdin）：`{name,runId,id,requestId,text}`，id 是对方发来的 task.id。
- `feishu-reply`：`{runId,eventId,requestId,text}`，回到原消息所在的会话。
- `links-*`（工作间连接和主 agent 互发消息）：见入口目录下的 `coordinator/LINKS.md`。
