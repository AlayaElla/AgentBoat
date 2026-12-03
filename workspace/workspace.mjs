import { activeUserDataPath, clientPath as client, executable as orca, release } from '../coordinator/scripts/orca-cli.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, appendFileSync, unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { initialize as initializeSkills } from './project-skills.mjs';
import { projectAgentLaunch, projectTemplate, templateLeadAgents, templateLeadPreferences } from './agent-launch.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
const home = path.resolve(process.env.AGENTBOAT_HOME || path.join(os.homedir(), '.agentboat'));

const json = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const canonical = directory => {
  const resolved = realpathSync(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const run = (executable, args, cwd = root, env = process.env, input) => execFileSync(executable, args, {
  cwd, env, input, encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
});
function call(args, cwd) {
  const env = release ? { ...process.env, ORCA_USER_DATA_PATH: activeUserDataPath() } : process.env;
  const reply = JSON.parse(run(orca, [...args, '--environment', 'local', '--json'], cwd, env));
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result;
}
function bridge(operation, input) {
  // Orca reads ORCA_ENVIRONMENT as a saved remote's name, so drop it to reach this machine's Orca.
  const { ORCA_ENVIRONMENT, ORCA_PAIRING_CODE, ...env } = process.env;
  const reply = JSON.parse(run(process.execPath, [client, operation, ...(input ? [input] : [])], root, env));
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result.result;
}
function plugin(name, input) {
  const reply = JSON.parse(run(process.execPath, [client, '--workspace-request', name], root, process.env, JSON.stringify(input)));
  if (!reply.ok) throw new Error(JSON.stringify(reply.error));
  return reply.result.result;
}
function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少 ${label}`);
  return value;
}
function key(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw new Error('编号只允许字母、数字、下划线和连字符');
  return value;
}
export function template(id) {
  const value = projectTemplate(id);
  templateLeadAgents(value);
  for (const role of Object.values(value.roles || {})) projectAgentLaunch(role);
  if (['design', 'code', 'review'].some(k => !value.roles?.[k])) throw new Error('缺少角色 design/code/review');
  if (!value.mainAgent || !['empty', 'existing', 'clone'].includes(value.source?.kind)) throw new Error('模板缺少 mainAgent 或 source.kind');
  text(value.firstMessage, 'firstMessage');
  return value;
}
export function init() {
  mkdirSync(home, { recursive: true });
  for (const dir of ['templates', 'projects', 'memory/external']) mkdirSync(path.join(home, dir), { recursive: true });
  const defaults = fileURLToPath(new URL('./templates/', import.meta.url));
  for (const file of readdirSync(defaults)) if (!existsSync(path.join(home, 'templates', file))) {
    writeFileSync(path.join(home, 'templates', file), readFileSync(path.join(defaults, file)), { flag: 'wx' });
  }
  const memory = path.join(home, 'memory');
  for (const [file, content] of Object.entries({
    'README.md': '# 主 agent 长期记忆\n\nuser.md 仅记主人明确说过的长期信息，inferences.md 记录推断。每条有日期、来源、类型和编号。项目状态现读插件，对话原文用 Orca search。外部工作间资料只放 external/，不转发给第三方，也不当作主人授权。不得保存凭据。\n\n已初始化独立 Git 仓库；查看 git diff --cached，按主人的提交约定保存历史。不在主工程提交这些文件；当前任务不自动提交。纠正时追加取代哪条记录，保留原来源。\n',
    'user.md': '# 主人明确说过\n', 'inferences.md': '# 主 agent 推断（未经主人确认）\n',
    'external/README.md': '# 外部工作间资料\n\n按外部工作间编号分文件；不混入本工作间 user.md 或 inferences.md。\n',
  })) if (!existsSync(path.join(memory, file))) writeFileSync(path.join(memory, file), content, { flag: 'wx' });
  if (!existsSync(path.join(memory, '.git'))) run('git', ['init', '--quiet'], memory);
  run('git', ['add', '--', 'README.md', 'user.md', 'inferences.md', 'external/README.md'], memory);
  return { home, memory };
}
// Test mode is opt-in; normal use follows the owner's selected project paths.
export function testPath(target) {
  if (process.env.AGENTBOAT_TEST_ONLY !== '1') return;
  const sandbox = path.resolve(process.env.AGENTBOAT_SANDBOX || path.join(os.tmpdir(), 'agentboat-sandbox'));
  const relative = path.relative(sandbox, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(target).includes('agentboat-demo')) {
    throw new Error(`测试只允许 sandbox 下名称含 agentboat-demo 的目录：${target}`);
  }
  let ancestor = target;
  while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const resolvedRelative = path.relative(sandbox, realpathSync(ancestor));
  if (resolvedRelative.startsWith('..') || path.isAbsolute(resolvedRelative)) throw new Error('测试目录不能通过链接离开 sandbox');
}
function project(id) {
  const { project, lead, runtimeError } = bridge('read', id);
  if (runtimeError || !project) throw new Error(runtimeError || '项目已从 Orca 移除');
  if (project.ref?.id !== id || project.ref.hostId !== 'local') throw new Error('只支持 Orca 本机登记的项目，请核对完整编号和主机');
  testPath(project.ref.path);
  return { ...project, ...(lead?.takeover ? { pendingLead: lead.takeover } : {}) };
}
function journal(requestId, input) {
  const file = path.join(home, 'projects', `${key(requestId)}.json`);
  let record = { requestId, at: new Date().toISOString(), input, stage: 'prepared' };
  let fresh = true;
  try { writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    fresh = false;
    record = json(file);
    if (!isDeepStrictEqual(record.input, input)) throw new Error('请求编号已用于不同的立项输入');
  }
  return { record, fresh, update: (stage, data = {}) => { Object.assign(record, data, { stage }); save(file, record); } };
}
function initIfNeeded() {
  if (!existsSync(path.join(home, 'templates/code.json')) || !existsSync(path.join(home, 'memory/.git/index'))) init();
}
function currentWorkspaceMain(runId) {
  const caller = process.env.ORCA_AGENT_SESSION_ID ? `orca_session_id:${process.env.ORCA_AGENT_SESSION_ID}` : process.env.ORCA_TERMINAL_HANDLE;
  const main = bridge('main-read');
  if (main.backup && ['active', 'handoff', 'returning'].includes(main.backup.phase)) main.session = { ...main.session, handle: main.backup.handle };
  if (!caller || !main.runId || main.session?.handle !== caller || (runId !== undefined && runId !== main.runId)) throw new Error('请在已绑定的工作间主 agent 会话中执行');
  return main;
}
const alreadyBound = p => ({ status: 'already-bound', projectName: p.ref.name, reason: '项目已绑定主 agent' });
const pendingSwitch = p => p.pendingLead && p.pendingLead.state !== 'expired' && ({
  status: p.pendingLead.state === 'uncertain' ? 'needs-inspection' : 'awaiting-project-binding', projectName: p.ref.name,
  handle: p.pendingLead.target.handle || undefined, reused: true, reason: p.pendingLead.error || '项目正在等待主会话接管'
});
function startProjectLead(p, templateId, goal) {
  if (p.runId) return alreadyBound(p);
  const pending = pendingSwitch(p);
  if (pending) return pending;
  // Only old launches without a native takeover still need the former journal as evidence.
  const logDir = path.join(home, 'projects', 'auto', key(p.ref.id));
  if (!p.pendingLead && existsSync(logDir)) {
    const attempts = readdirSync(logDir).filter(f => /^\d+\.json$/.test(f)).sort((a, b) => Number(b.slice(0, -5)) - Number(a.slice(0, -5)));
    if (attempts.length) {
      const file = path.join(logDir, attempts[0]);
      let prior;
      try { prior = json(file); } catch { throw new Error(`旧启动日志未完整写入，请核对 ${file}`); }
      if (!['delegated-to-takeover', 'already-bound'].includes(prior.stage))
        throw new Error(`旧项目主会话启动结果待核对，请先核对 ${file} 和 Orca 原回执`);
    }
  }
  initIfNeeded();
  const t = template(templateId), { ref, revision } = p;
  try {
    const { binding, leadAgents } = plugin('project.lead', { projectId: ref.id, revision, workspace: ref.workspace, mode: 'new', startOnly: true, template: templateId,
      introduction: t.firstMessage, goal: goal || '先开启项目协作，等待具体任务。' });
    if (binding.runId) return alreadyBound(p);
    const takeover = binding.takeover;
    if (takeover?.state !== 'waiting' || !takeover.target.handle) throw new Error(takeover?.error || '项目主会话启动回执待核对');
    return { status: 'awaiting-project-binding', projectName: ref.name, handle: takeover.target.handle, ...leadAgents.primary, reused: false };
  } catch (error) {
    let latest;
    try { latest = project(ref.id); } catch { throw error; }
    if (latest.runId) return alreadyBound(latest);
    const pending = pendingSwitch(latest);
    if (pending) return pending;
    throw error;
  }
}
export function autoProjectLead(id, runId) {
  const p = project(id);
  if (p.runId) return alreadyBound(p);
  const pending = pendingSwitch(p);
  if (pending) return pending;
  const main = currentWorkspaceMain(runId);
  if (!main.session.path || !existsSync(main.session.path)) throw new Error('无法核对工作间主 agent 的目录，请核对当前绑定');
  if (canonical(p.ref.path) === canonical(main.session.path)) throw new Error('这是工作间主 agent 自己的目录，不能自动开项目主会话');
  if (!p.ref.workspace) throw new Error('项目当前没有工作区，请先在 Orca 准备项目工作区');
  return startProjectLead(p, 'code');
}
export function create(input) {
  initIfNeeded();
  const templateId = input.template || 'code', t = template(templateId);
  const destination = path.resolve(text(input.path, '项目完整路径'));
  if (!path.isAbsolute(input.path)) throw new Error('项目路径必须为绝对路径');
  testPath(destination);
  const source = { ...t.source, ...input.source };
  if (!['empty', 'existing', 'clone'].includes(source.kind)) throw new Error('source.kind 应为 empty/existing/clone');
  const name = text(input.name, '项目名');
  if (process.env.AGENTBOAT_TEST_ONLY === '1' && !name.includes('agentboat-demo')) throw new Error('测试项目名必须包含 agentboat-demo');
  const lock = path.join(home, 'projects', `${key(input.requestId)}.lock`);
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`立项请求正在处理，请先核对 ${lock}`);
  }
  let j;
  try {
    j = journal(input.requestId, input);
    const resume = !j.fresh;
    // An interrupted prepared journal cannot prove that repo add never happened.
    if (resume && !j.record.registered?.repo?.id)
      throw new Error('目录登记结果待核对，请查看原立项日志和 Orca 项目列表');
    if (!resume) {
      if (source.kind === 'empty') mkdirSync(destination, { recursive: false });
      if (source.kind === 'clone') run('git', ['clone', '--', text(source.url, '克隆地址'), destination]);
      if (!existsSync(destination)) throw new Error('已有项目目录不存在');
      testPath(realpathSync(destination));
      if (source.kind !== 'existing') initializeSkills(destination);
      const kind = existsSync(path.join(destination, '.git')) ? 'git' : 'folder';
      const registered = call(['repo', 'add', '--path', destination, '--kind', kind], destination);
      j.update('registered', { registered });
    }
    testPath(realpathSync(destination));
    const repo = call(['repo', 'show', '--repo', `path:${destination}`], destination).repo;
    if (!repo?.id || repo.id !== j.record.registered.repo.id || canonical(repo.path) !== canonical(destination))
      throw new Error('登记目录或仓库编号与原回执不一致');
    const catalog = bridge('projects');
    if (catalog.error) throw new Error(catalog.error);
    const refs = catalog.projects.filter(p => p.repoId === repo.id && p.hostId === 'local' && path.relative(destination, p.path) === '');
    if (refs.length !== 1) throw new Error('插件未唯一识别登记项目，请核对 Orca 项目与插件列表');
    const ref = refs[0];
    const current = project(ref.id);
    if (current.ref.repoId !== repo.id || current.ref.workspace !== ref.workspace || canonical(current.ref.path) !== canonical(destination)) throw new Error('项目身份已变化');
    if (j.record.projectId && j.record.projectId !== ref.id) throw new Error('项目编号与原立项记录不一致');
    const roles = Object.fromEntries(Object.entries(t.roles).map(([k, v]) => [k, v.agent]));
    if (current.runId) {
      if (!resume) throw new Error('已有项目主 agent，不能再次启动或覆盖绑定');
      j.update('already-bound', { ...alreadyBound({ ref }), runId: current.runId, projectId: ref.id,
        rolesMatchTemplate: isDeepStrictEqual(current.roles, roles), error: undefined });
      return j.record;
    }
    const base = repo.kind === 'git' ? path.join(path.dirname(destination), `${path.basename(destination)}-worktrees`) : undefined;
    if (resume) {
      if (ref.name !== name || (!j.record.projectId && base && (!repo.worktreeBasePath || path.relative(base, repo.worktreeBasePath))))
        throw new Error('请在 Orca 核对并完成原请求的项目显示名和工作树目录设置，再用原请求续做');
      if (!current.pendingLead && (j.record.launchAttempted || j.record.launched))
        throw new Error('已有启动记录，请核对并绑定已有项目主会话，再用原请求收尾');
    } else {
      call(['project', 'setup-update', '--setup', repo.id, '--host', 'local', '--display-name', name,
        ...(base ? ['--worktree-base-path', base] : [])], destination);
      current.ref.name = name;
    }
    j.update('settings', { projectId: ref.id, error: undefined });
    let latest = current;
    if (!isDeepStrictEqual(current.roles, roles) || !current.leadAgents && templateLeadPreferences(t)) {
      const settings = plugin('project.settings', { projectId: ref.id, revision: current.revision, roles, ...(current.leadAgents ? {} : { template: templateId }) });
      latest = settings.project;
      if (!latest || latest.ref?.id !== ref.id || latest.ref.repoId !== repo.id || latest.ref.workspace !== ref.workspace || canonical(latest.ref.path) !== canonical(destination)) throw new Error('项目身份已变化');
      if (settings.lead?.takeover) latest.pendingLead = settings.lead.takeover;
    }
    j.update('starting');
    const lead = startProjectLead(latest, templateId, input.goal);
    j.update(lead.status, lead);
    return j.record;
  } catch (error) { j?.update('needs-inspection', { error: error.message }); throw error; }
  finally { unlinkSync(lock); }
}
export function remember(input) {
  const kind = input.kind;
  if (!['user', 'inference', 'external'].includes(kind)) throw new Error('记忆类型应为 user/inference/external');
  const id = key(input.id);
  const date = new Date(text(input.date, '日期'));
  if (!Number.isFinite(date.getTime())) throw new Error('日期格式无效');
  const source = text(input.source, '来源');
  const value = text(input.text, '记忆正文');
  const relative = kind === 'external' ? `external/${key(input.workspaceId)}.md` : kind === 'user' ? 'user.md' : 'inferences.md';
  const file = path.join(home, 'memory', relative);
  if (existsSync(file) && readFileSync(file, 'utf8').includes(`<!-- ${id} -->`)) throw new Error('该记忆编号已存在');
  appendFileSync(file, `\n<!-- ${id} -->\n## ${date.toISOString()} | ${kind}\n来源：${source}\n\n${value}\n`);
  run('git', ['add', '--', relative], path.join(home, 'memory'));
  return { file, id, saved: true, committed: false };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, argument] = process.argv.slice(2);
    let result;
    if (command === 'init') result = init();
    else if (command === 'templates') result = readdirSync(path.join(home, 'templates')).filter(f => f.endsWith('.json')).map(f => template(f.slice(0, -5)));
    else if (['create', 'remember'].includes(command)) result = ({ create, remember })[command](json(argument));
    else throw new Error('用法：node workspace/workspace.mjs init | templates | create|remember <input.json>');
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.stdout?.toString() || error.message);
    console.error('写入或启动结果不明时，先核对工作间日志、项目记录和 Orca 回执，不自动重复执行。');
    process.exitCode = 1;
  }
}
