import { activeUserDataPath, currentCaller, executable, ownerMessages, release } from './orca-cli.mjs';
import { installedRequest } from './cli-bridge.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';

const [operation, argument, flag, taskId, extra] = process.argv.slice(2);
const sourceList = operation === 'owner-messages';
if (sourceList && argument) throw new Error('用法：owner-messages');
const replyDecision = operation === 'reply-decision';
if (replyDecision && (!argument || !flag || !taskId || extra)) throw new Error('用法：reply-decision <项目编号> <任务编号> <决定编号>');
const feedbackFile = operation === 'feedback-file';
const decisionFile = feedbackFile && process.argv.length === 9 && process.argv[8] === '--decision';
if (feedbackFile && (process.argv.length !== 8 && !decisionFile || !/^[1-9]\d*$/.test(extra ?? '')))
  throw new Error('用法：feedback-file <项目编号> <任务编号> <事项编号> <版本> <附件编号> [--decision]');
const brief = operation === 'overview' && argument === '--brief';
const readOptions = operation === 'read' ? parseArgs({ args: process.argv.slice(4), options: { full: { type: 'boolean' }, task: { type: 'string' }, source: { type: 'string' } } }).values : {};
if (operation === 'overview' && (argument && !brief || flag)) throw new Error('用法：node client.mjs overview [--brief]');
if (operation === 'read' && (!argument || argument.startsWith('--') || readOptions.task === '' || readOptions.source === '' || (readOptions.task && readOptions.source)))
  throw new Error('用法：node client.mjs read <projectId> [--task <taskId> | --source <sourceId>] [--full]');
const leadBind = operation === 'project-lead-bind', leadSwitch = operation === 'project-lead-switch';
const manage = {
  'project-lead-create': 'workspace.manageProjectLead', 'project-lead-bind-existing': 'workspace.manageProjectLead',
  'project-lead-unbind': 'project.lead.unbind', 'main-unbind': 'workspace.agent.unbind'
};
const managing = Object.hasOwn(manage, operation);
const automatic = (leadBind || operation === 'main-bind') && argument === '--auto';
const leadActions = ['lead-take', 'lead-ready', 'lead-handoff', 'lead-resume'];
const leadAction = leadActions.includes(operation);
const allowed = [...Object.keys(manage), ...leadActions, 'projects', 'overview', 'main-read', 'main-bind', 'project-lead', 'project-lead-switch', 'project-lead-bind', 'message', 'read', 'bind', 'submit', 'feedback', 'feedback-file', 'reply-decision', 'owner-messages', 'worker-feedback', 'feishu-reply', 'links-read', 'links-refresh', 'links-invite', 'links-cancel-invite', 'links-join', 'links-configure', 'links-rename', 'links-share', 'links-relate', 'links-revoke', 'links-send', 'hide', 'restore', 'delete', 'main-targets', 'connections', 'connection-read', 'connection-check', 'connection-send', 'connection-reply'];
if (!allowed.includes(operation)) throw new Error('用法：node client.mjs projects|overview|main-read|main-targets|connections | connection-read|connection-check <名字> | main-bind|project-lead-switch|project-lead-bind|connection-send|connection-reply|links-send < stdin | read|project-lead <projectId> | bind|submit|message|feedback|feishu-reply|hide|restore|delete <input.json>');
const caller = currentCaller();
const profileEnv = release ? { ...process.env, ORCA_USER_DATA_PATH: activeUserDataPath() } : process.env;
const currentRun = () => JSON.parse(execFileSync(executable, ['orchestration', 'run-current', '--environment', 'local', '--json', '--full'], { encoding: 'utf8', windowsHide: true, env: profileEnv, timeout: 25000, maxBuffer: 1024 * 1024 }));

function readInput(file) {
  const raw = readFileSync(file, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}
function managementInput() {
  const main = operation === 'main-unbind', unbind = operation.endsWith('-unbind'), existing = operation.endsWith('-existing');
  const bool = { type: 'boolean' }, string = { type: 'string' };
  const { positionals, values } = parseArgs({ args: process.argv.slice(3), allowPositionals: true,
    options: unbind ? { 'close-terminal': bool, ...(main && { confirm: bool }) }
      : { replace: bool, ...(!existing && { agent: string, goal: string }) } });
  if (main && !values.confirm) throw new Error('解绑工作间主 agent 需要 --confirm');
  if (positionals.length !== (main ? 0 : existing ? 2 : 1) || positionals.some(v => !v.trim())) throw new Error('请核对项目编号和会话参数');
  if (!caller) throw new Error('请在已绑定的工作间主 agent 会话中执行');
  const current = currentRun();
  if (!current.ok || !current.result?.run?.id) throw new Error('当前会话没有协调 Run');
  return { caller, runId: current.result.run.id, ...(!main && { projectId: positionals[0] }),
    ...(unbind ? { closeTerminal: !!values['close-terminal'], ...(main && { confirm: true }) }
      : { mode: existing ? 'existing' : 'new', handle: positionals[1], agent: values.agent, goal: values.goal, replace: !!values.replace }) };
}
async function autoBinding() {
  const token = leadBind ? taskId : flag;
  if (!caller || !/^[\w-]{43}$/.test(token ?? '') || process.argv.length !== (leadBind ? 6 : 5))
    throw new Error('请在目标会话中执行完整的接管命令');
  const reply = await installedRequest(leadBind ? 'project.lead' : 'workspace.agent', leadBind ? { projectId: flag } : { operation: 'read' });
  const view = reply.result?.result, binding = leadBind ? view?.binding : view;
  if (!reply.ok || binding?.takeover?.target.handle !== caller || binding.takeover.state === 'expired') throw new Error('接管目标已变化，请核对绑定');
  const created = JSON.parse(execFileSync(executable, ['orchestration', 'run-create', '--objective',
    leadBind ? `管理 AgentBoat 项目 ${flag}` : '管理 AgentBoat 工作间', '--environment', 'local', '--json', '--full'],
    { encoding: 'utf8', windowsHide: true, env: profileEnv, timeout: 25000, maxBuffer: 1024 * 1024 }));
  const run = created.result?.run;
  if (!created.ok || !/^run_[\w-]+$/.test(run?.id ?? '') || run.coordinator_handle != null && run.coordinator_handle !== caller)
    throw new Error('无法为当前会话创建协调 Run');
  return { operation: 'bind', ...(leadBind && { projectId: flag }), token, runId: run.id, revision: binding.revision, requestId: randomUUID() };
}
const input = managing ? managementInput() : automatic ? await autoBinding() : leadAction ? { runId: argument, action: operation.slice(5), caller, token: flag, ...(taskId ? { note: taskId } : {}) } : operation === 'connections' ? { operation: 'read' } : operation.startsWith('connection-') ? { ...(['connection-read','connection-check'].includes(operation) ? { name: argument } : readInput(0)), operation: operation.slice(11) } : operation.startsWith('links-') ? { ...(['links-join', 'links-configure', 'links-rename', 'links-share', 'links-relate', 'links-revoke', 'links-send'].includes(operation) ? readInput(0) : {}), operation: operation.slice(6) } : ['projects', 'overview'].includes(operation) ? null : operation === 'main-read' ? { operation: 'read' } : operation === 'read'
  ? { projectId: argument, taskId: readOptions.task, ...(readOptions.source && { sourceId: readOptions.source }), full: !!readOptions.full }
  : replyDecision ? { projectId: argument, taskId: flag, decisionId: taskId }
  : feedbackFile ? { projectId: argument, taskId: flag, itemId: taskId, itemRevision: Number(extra), attachmentId: process.argv[7], ...(decisionFile && { kind: 'decision' }) }
  : operation === 'project-lead' ? { projectId: argument }
  : operation === 'main-targets' || sourceList ? null
  : { ...readInput(operation === 'main-bind' || leadBind || leadSwitch ? 0 : argument), ...(['message', 'feedback', 'worker-feedback', 'feishu-reply', 'project-lead-switch'].includes(operation) ? {} : { operation: operation === 'main-bind' || leadBind ? 'bind' : operation }) };
if (leadSwitch && !['existing', 'new', 'promote', 'cancel'].includes(input.mode)) throw new Error('请选择 existing、new、promote 或 cancel');
if (operation === 'main-bind' || leadBind || leadSwitch) {
  if (!automatic && argument && (operation !== 'main-bind' || argument !== '--check')) throw new Error('请从标准输入传入绑定或切换请求');
  if (!caller) throw new Error('请在对应的 Orca 会话中调用该命令');
  // Chat identity is only declarable in the session's own process; never pass --from here.
  let current;
  try {
    current = currentRun();
  } catch { throw new Error('无法读取当前会话的 Run；请在目标 Orca 会话重试 run-current，勿填写其他会话身份'); }
  if (!current.ok || !current.result?.run?.id) throw new Error('当前会话没有协调 Run；请先在本会话运行 orca orchestration run-create');
  if (automatic && current.result.run.id !== input.runId) throw new Error('当前会话的协调 Run 已变化');
  if (leadSwitch) input.runId = current.result.run.id;
  else { input.currentRunId = current.result.run.id; input.caller = caller; }
  if (leadBind && !input.token) throw new Error('接管项目主会话需要本次接管凭据');
  if (argument === '--check') input.checkOnly = true;
}
const delegatedFeedback = operation === 'feedback' && Object.hasOwn(input, 'id');
const ownerFeedback = !delegatedFeedback && operation === 'feedback' && Object.hasOwn(input, 'ownerSource');
const ownerRelay = operation === 'message' && Object.hasOwn(input, 'ownerDecision');
const workerQuestion = operation === 'submit' && Array.isArray(input.task?.decisions) && input.task.decisions.some(d => d?.orcaQuestionId !== undefined);
if (ownerFeedback || ownerRelay || workerQuestion || feedbackFile || operation === 'worker-feedback' || replyDecision) {
  if (!caller) throw new Error('请在收到反馈的 Orca 会话中执行此命令');
  input.caller = caller;
  if (ownerFeedback || ownerRelay || workerQuestion || feedbackFile || replyDecision) {
    const current = currentRun();
    if (!current.ok || !current.result?.run?.id) throw new Error('未确认当前主会话的 Run');
    input.runId = current.result.run.id;
  }
} else if (!delegatedFeedback && ['bind', 'submit', 'feedback', 'hide', 'restore', 'delete'].includes(operation)) {
  delete input.caller;
  if (caller) input.caller = caller;
  if (operation === 'bind' && !input.runId) {
    try {
      const current = currentRun();
      if (current.ok && current.result?.run?.id) input.runId = current.result.run.id;
    } catch { /* Missing Run stays diagnosed by the bind handler. */ }
  }
}
if (leadAction && (!caller || !argument || !flag || extra || (operation === 'lead-handoff') !== !!taskId)) throw new Error('请在收到通知的 Orca 会话中执行原命令，交接说明用引号括起');
const handlers = {
  ...manage,
  projects: 'projects.list', overview: brief ? 'workspace.overview.brief' : 'workspace.overview',
  read: 'project.agent.read', submit: 'project.agent.submit', bind: 'project.bind', 'project-lead-bind': 'project.bind',
  'project-lead': 'project.lead', 'project-lead-switch': 'workspace.projectLead',
  'main-read': 'workspace.agent', 'main-bind': 'workspace.agent', 'main-targets': 'workspace.agent.targets',
  message: 'workspace.message.receipt', feedback: delegatedFeedback ? 'workspace.linkFeedback' : 'project.feedback',
  'feedback-file': 'project.locateFeedbackFile', 'reply-decision': 'project.decisionReply', 'worker-feedback': 'project.workerFeedback',
  'feishu-reply': 'workspace.reply', connections: 'workspace.connections',
  hide: 'project.visibility', restore: 'project.visibility', delete: 'project.delete'
};
const maintenance = ['hide', 'restore', 'delete'].includes(operation);
const handler = leadAction ? 'lead.control' : operation.startsWith('links-') ? 'workspace.links'
  : operation.startsWith('connection-') ? 'workspace.connections' : handlers[operation];
if (maintenance) { delete input.operation; if (operation !== 'delete') input.hidden = operation === 'hide'; }
try {
  const request = () => installedRequest(handler, input);
  let reply = sourceList ? { ok: true, result: { messages: (await ownerMessages(caller, executable)).slice(-10) } } : await request();
  if (leadAction) {
    const first = reply;
    const next = first.result?.result;
    if (first.ok && typeof next?.park === 'string' && operation === 'lead-handoff') {
      const own = currentRun().result?.run;
      const parked = own?.objective === next.park ? own : own?.id === argument ? JSON.parse(execFileSync(executable,
        ['orchestration', 'run-create', '--objective', next.park, '--environment', 'local', '--json', '--full'],
        { encoding: 'utf8', windowsHide: true, env: profileEnv, timeout: 25000 })).result?.run : undefined;
      if (!parked?.id || parked.objective !== next.park) throw new Error('未确认备用会话的待命 Run');
      input.standbyRunId = parked.id;
      reply = await request();
    }
    if (argument && first.ok && (next?.useRun === argument || next?.checkRun === argument)) {
      let used;
      if (next.useRun) {
        const reply = JSON.parse(execFileSync(executable, ['orchestration', 'run-use', '--id', argument, '--environment', 'local', '--json', '--full'], { encoding: 'utf8', windowsHide: true, env: profileEnv, timeout: 25000 }));
        used = reply.result?.run;
        if (!reply.ok || used?.id !== argument) throw new Error('Run 接管回执待核对');
      }
      const current = currentRun(), run = current.result?.run;
      if (!current.ok || run?.id !== argument || !Number.isSafeInteger(run.consumer_generation) ||
        (run.coordinator_handle !== caller && !(process.env.ORCA_AGENT_SESSION_ID && run.coordinator_handle === null)) ||
        (used && (used.consumer_generation !== run.consumer_generation || used.coordinator_handle !== run.coordinator_handle))) throw new Error('当前会话的 Run 接管回执不符');
      input.currentRunId = run.id;
      input.generation = run.consumer_generation;
      input.confirm = true;
      reply = await request();
    }
  }
  const view = reply.result?.result;
  // Dispatch checks the handler's rejection before retrying a conflicting submission.
  if (reply.error?.code === 'invalid_request' && operation === 'submit') {
    process.stderr.write(JSON.stringify(reply) + '\n');
    process.exit(1);
  }
  if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error);
  const success = reply.ok && reply.result?.ok !== false;
  if (replyDecision) {
    const decision = view?.decision;
    const runId = input.runId;
    if (!success || !runId || runId !== view?.runId || view.projectId !== argument || view.taskId !== flag || decision?.id !== taskId)
      throw new Error('请在当前项目主会话的 Run 中回送决定');
    if (decision?.answer === undefined || !decision.orcaQuestions?.length) throw new Error('没有可回送的已入账决定');
    const feedback = decision.history.at(-1), note = feedback?.note;
    const files = feedback?.attachments?.length ? `\n\n附件 · 决定 ${taskId} · 第 ${feedback.revision} 版\n` +
      feedback.attachments.map(f => `- ${f.name}（${f.id}）`).join('\n') + '\n如需查看，请在原任务记录中打开，或请项目主会话核对。' : '';
    const body = (decision.answer === null ? '此决定已撤下，请结束等待并与项目主会话核对。' : decision.answer) + (note ? `\n\n备注\n${note}` : '') + files;
    const replies = decision.orcaQuestions.map(q => {
      if (q.runId !== runId) return { questionId: q.id, runId: q.runId, error: '原问题在其他 Run，请由该 Run 当前协调者核对并回复' };
      try {
        const raw = execFileSync(executable, ['orchestration', 'reply', '--run', q.runId, '--id', q.id, '--body-file', '-', '--environment', 'local', '--json', '--full'],
          { input: body, encoding: 'utf8', windowsHide: true, env: profileEnv, timeout: 25000, maxBuffer: 1024 * 1024 });
        const receipt = JSON.parse(raw), answer = receipt.result?.message;
        if (!receipt.ok || answer?.thread_id !== q.id || answer.run_id !== q.runId || answer.to_handle !== q.from ||
            answer.from_handle !== `run:${q.runId}` || answer.body !== body || !/^msg_[\w-]+$/.test(answer.id))
          throw Error('原问题答复回执待核对');
        return { questionId: q.id, replyId: answer.id, duplicate: !!receipt.result.duplicate };
      } catch (error) {
        let detail;
        try { detail = JSON.parse(error.stdout).error; } catch { /* A transport failure does not prove a send. */ }
        return { questionId: q.id, runId: q.runId, error: detail?.message ?? '原问题答复结果待核对', ...(detail?.code && { code: detail.code }), ...(detail?.data && { recovery: detail.data }) };
      }
    });
    const ok = replies.every(r => r.replyId);
    reply = { ok, result: { projectId: argument, taskId: flag, decisionId: taskId, replies } };
    if (!ok) process.exitCode = 1;
  }
  let submission;
  if (operation === 'submit' && success) {
    const project = view?.project;
    const task = view?.submitted;
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    if (!project?.ref || project.ref.id !== input.projectId || !task || task.id !== input.task?.id ||
        task.runId !== project.runId || task.revision !== project.revision || !Number.isFinite(Date.parse(task.submittedAt)) ||
        typeof task.pendingAcceptance !== 'boolean' || typeof task.pendingDecision !== 'boolean' ||
        !Array.isArray(task.executions) || !Array.isArray(task.decisionQuestionIds) ||
        !project.requests?.some(r => r.id === input.requestId && r.fingerprint === fingerprint)) {
      process.stderr.write(`提交回执待核对，请用 read ${JSON.stringify(input.projectId)} --task ${JSON.stringify(input.task?.id)} 核对。\n`);
      process.exit(1);
    }
    submission = { projectId: project.ref.id, runId: project.runId, revision: project.revision, requestId: input.requestId, taskId: task.id, phase: task.phase,
      pendingAcceptance: task.pendingAcceptance, pendingDecision: task.pendingDecision, submittedAt: task.submittedAt, executions: task.executions };
    if (workerQuestion) {
      const registered = new Set(task.decisionQuestionIds);
      submission.decisionQuestionIds = input.task.decisions.map(d => d.orcaQuestionId).filter(id => registered.has(id));
    }
  }
  if (success && view) {
    const project = view.project;
    if (project && ['submit', 'feedback', 'message', 'bind', 'project-lead-bind', 'hide', 'restore'].includes(operation)) {
      const { ref, revision, runId } = project;
      const receipt = { project: { ref, revision, runId }, projectId: ref?.id ?? view.projectId ?? input.projectId, revision: revision ?? view.revision };
      if (operation === 'message') {
        if (view.nativeMail) receipt.nativeMail = view.nativeMail;
        if (ownerRelay) receipt.sourceId = `workspace-agent:${createHash('sha256').update(JSON.stringify([receipt.projectId, input.requestId.trim()])).digest('hex')}`;
        receipt.queued = view.queued ?? false;
        if (view.queued) {
          try {
            const { autoProjectLead } = await import('../../workspace/workspace.mjs');
            receipt.autoLaunch = await autoProjectLead(input.projectId, input.runId);
          } catch (error) {
            receipt.autoLaunch = { status: 'not-confirmed', projectName: ref?.name, reason: error.message };
          }
        }
      } else if (operation !== 'submit' && operation !== 'feedback') {
        receipt.hidden = view.hidden !== undefined ? !!view.hidden : !!project.hidden;
        receipt.bound = view.bound !== undefined ? !!view.bound : !!runId;
        receipt.session = view.session ?? view.lead?.session;
      }
      reply.result.result = receipt;
    } else if (operation === 'links-send') {
      if (Array.isArray(view.peers)) {
        const peer = view.peers.find(p => p.id === input.id.trim());
        reply.result.result = { id: input.id, requestId: input.requestId, revision: view.revision, pendingMessages: peer?.pendingMessages ?? null };
      }
    } else if (operation === 'connection-send' || operation === 'connection-reply') {
      if (Array.isArray(view.a2a?.entries)) {
        const entry = view.a2a.entries.find(e => operation === 'connection-send'
          ? e.direction === 'outgoing' && e.id === input.requestId.trim()
          : e.direction === 'incoming' && e.task.id === input.id.trim() && e.replyId === input.requestId.trim());
        reply.result.result = { requestId: input.requestId, revision: view.a2a.revision, taskId: entry?.task.id, contextId: entry?.task.contextId,
          state: entry?.task.status.state ?? 'uncertain', error: entry?.error };
      }
    } else if (operation === 'main-bind' && !input.checkOnly && view.runId === input.runId && view.session?.handle === caller) {
      try {
        const { writeMainRoleCards } = await import('./main-role-card.mjs');
        writeMainRoleCards(view.session.path);
      } catch (error) { view.roleCardWarning = `绑定已成功，角色卡未完整写入：${error.message}。修正后用原请求重试。`; }
    }
    if (operation === 'feedback' && (project || view.state === 'submitted' || (view.projectId !== undefined && view.revision !== undefined))) {
      const receipt = reply.result.result;
      receipt.projectId = input.projectId;
      if (ownerFeedback) receipt.requestId = input.requestId;
      receipt.items ??= input.items.map(({ taskId, kind, itemId, itemRevision, result }) => ({
        taskId, kind, itemId, ...(ownerFeedback && { itemRevision }), status: result || (kind === 'decision' ? 'answered' : 'replied')
      }));
    }
  }
  const output = submission ? { submission, ok: true, ...reply } : reply;
  process.stdout.write(JSON.stringify(output, null, operation === 'main-bind' && !input.checkOnly ? 2 : undefined) + '\n');
} catch (e) {
  let error = e;
  for (const output of [e.stdout, e.stderr]) {
    if (!output?.length) continue;
    try { const reply = JSON.parse(output); if (reply.error) { error = reply.error; break; } } catch { /* Keep the CLI diagnostic. */ }
  }
  process.exitCode = 1;
  if (['approval_required', 'approval_stale'].includes(error?.code) ||
    ['unavailable', 'consent_required'].includes(error?.data?.requestCode) ||
    error?.code === 'invalid_argument' && /is not approved and enabled, so its worker cannot run/i.test(error.message))
    process.stderr.write('插件正在重载或等待批准，稍后重试。写入结果待核对时，请沿用原请求编号。\n');
  else if (e.stdout || e.stderr) process.stderr.write(e.stdout || e.stderr);
  else process.stderr.write(e.message + '\n');
}
