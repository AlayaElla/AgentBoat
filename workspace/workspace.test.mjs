import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, cpSync, appendFileSync, existsSync, rmSync, mkdirSync, realpathSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import code from './templates/code.json' with { type: 'json' };
import { launchReceipt, projectLeadAgents, templateLeadAgents, templateLeadPreferences } from './agent-launch.mjs';

const sandboxPath = path.resolve(process.env.AGENTBOAT_SANDBOX || path.join(os.tmpdir(), 'agentboat-sandbox'));
mkdirSync(sandboxPath, { recursive: true });
const sandbox = realpathSync(sandboxPath);
const testHome = mkdtempSync(path.join(sandbox, 'agentboat-demo-unit-'));
process.env.AGENTBOAT_HOME = testHome;
process.env.AGENTBOAT_SANDBOX = sandbox;
process.env.AGENTBOAT_TEST_ONLY = '1';
const api = await import('./workspace.mjs');
const defaultLeadAgents = templateLeadAgents(code);

after(() => {
  const resolved = path.resolve(testHome);
  assert.equal(path.dirname(resolved), sandbox);
  assert.match(path.basename(resolved), /^agentboat-demo-unit-/);
  rmSync(resolved, { recursive: true, force: true });
});

test('code 模板提供默认主备和分工，旧原版读取时升级，定制模板原样保留', () => {
  const expectedLeads = { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } };
  assert.deepEqual(projectLeadAgents(), expectedLeads);
  assert.deepEqual(projectLeadAgents({}, 'codex').backup, { agent: 'antigravity' });
  assert.deepEqual(projectLeadAgents({ backup: { agent: 'codex' } }, 'codex').backup, { agent: 'codex' });
  assert.equal(projectLeadAgents({ backup: null }, 'codex').backup, null);
  api.init();
  const local = path.join(testHome, 'templates/code.json');
  assert.deepEqual(JSON.parse(readFileSync(local, 'utf8')), code);
  assert.deepEqual(projectLeadAgents(), expectedLeads);
  assert.deepEqual(api.template('code').roles, {
    design: { agent: 'codex' }, code: { agent: 'codex' }, review: { agent: 'codex' },
  });

  const v036 = {
    id: 'code',
    name: '代码项目：Claude 设计，Codex 编码和审查',
    mainAgent: { agent: 'codex' },
    backupAgent: { agent: 'antigravity' },
    backupAgents: {
      codex: { agent: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', surface: 'chat' },
      claude: { agent: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', surface: 'chat' },
    },
    roles: { design: { agent: 'claude' }, code: { agent: 'codex' }, review: { agent: 'codex' } },
    source: { kind: 'empty' },
    firstMessage: '开启项目协作。先核对当前项目与目标，按模板分工；只在有明确工作时派工，用户的决定与验收必须保留原话。项目 skill 的编辑源为 .agents/skills，提议放 .agentboat/skill-proposals，由项目主 agent 审核发布并合并后共享；Claude 副本由 project-skills.mjs 生成。',
  };
  const { id, name, roles, source, firstMessage, backupAgents } = v036;
  const v010 = { id, name, roles, source, firstMessage, mainAgent: { agent: 'claude', surface: 'chat' } };
  const v038 = {
    id, name: '代码项目：Antigravity 设计，Codex 编码和审查', source, firstMessage,
    mainAgent: { agent: 'antigravity' }, backupAgent: { agent: 'codex' },
    roles: { ...roles, design: { agent: 'antigravity' } },
  };
  for (const old of [v036, { ...v010, backupAgents }, v010, { ...v010, mainAgent: backupAgents.claude }, { ...v038, backupAgents }, v038]) {
    const contents = '\uFEFF' + JSON.stringify(old);
    writeFileSync(local, contents);
    assert.deepEqual(api.template('code'), code);
    assert.equal(templateLeadPreferences(api.template('code')), undefined);
    assert.deepEqual(projectLeadAgents(), expectedLeads);
    assert.equal(readFileSync(local, 'utf8'), contents);
  }

  const customized = { ...v038, backupAgent: null };
  const contents = JSON.stringify(customized);
  writeFileSync(local, contents);
  api.init();
  assert.deepEqual(api.template('code'), customized);
  assert.deepEqual(projectLeadAgents(), { primary: v038.mainAgent, backup: null });
  assert.deepEqual(templateLeadPreferences(api.template('code')), { primary: v038.mainAgent, backup: null });
  assert.equal(readFileSync(local, 'utf8'), contents);
  assert.throws(() => api.template('../escape'));
});

test('模板省略备用时使用与主用不同的代理', () => {
  assert.deepEqual(templateLeadAgents({ mainAgent: { agent: 'codex' } }),
    { primary: { agent: 'codex' }, backup: { agent: 'antigravity' } });
  assert.deepEqual(templateLeadAgents({ mainAgent: { agent: 'claude' } }),
    { primary: { agent: 'claude' }, backup: { agent: 'codex' } });
});

test('记忆按来源隔离、带日期、重复记录拒绝追加', () => {
  api.init();
  const entry = { id: 'fact-1', kind: 'user', date: '2026-11-14T00:00:00Z', source: '测试主人 / msg-1', text: '偏好短回答' };
  api.remember(entry);
  const user = readFileSync(path.join(testHome, 'memory/user.md'), 'utf8');
  assert.match(user, /2026-11-14T00:00:00.000Z/);
  assert.match(user, /测试主人 \/ msg-1/);
  assert.throws(() => api.remember(entry), /已存在/);
  assert.equal(readFileSync(path.join(testHome, 'memory/user.md'), 'utf8'), user);
  api.remember({ ...entry, id: 'infer-1', kind: 'inference', text: '未经确认的推断' });
  api.remember({ ...entry, id: 'external-1', kind: 'external', workspaceId: 'other', text: '外部内容' });
  assert.doesNotMatch(readFileSync(path.join(testHome, 'memory/user.md'), 'utf8'), /推断|外部内容/);
  assert.match(readFileSync(path.join(testHome, 'memory/external/other.md'), 'utf8'), /外部内容/);
  assert.match(execFileSync('git', ['ls-files'], { cwd: path.join(testHome, 'memory'), encoding: 'utf8' }), /user.md/);
  assert.throws(() => api.remember({ ...entry, kind: 'external', workspaceId: '../escape' }));
  assert.throws(() => api.remember({ ...entry, id: 'bad-date', date: 'bad' }));
  api.testPath(path.join(sandbox, 'agentboat-demo-project'));
  assert.throws(() => api.testPath(path.join(path.dirname(sandbox), 'AgentBoat')));
  assert.throws(() => api.testPath(`${sandbox}-other/agentboat-demo-project`));
  assert.throws(() => api.testPath(path.join(sandbox, 'real-project')));
  assert.equal(existsSync(path.join(testHome, 'memory/.git')), true);
  const launch = { outcome: { handle: 'agent-1' }, prompt: { outcome: 'journaled' } };
  assert.equal(launchReceipt(launch), 'agent-1');
  assert.throws(() => launchReceipt({ launch }));
  assert.equal(launchReceipt({ outcome: { kind: 'structured', handle: 'tab', sessionId: 'test-chat' }, prompt: { outcome: 'journaled' } }), 'orca_session_id:test-chat');
  assert.throws(() => launchReceipt({ outcome: { handle: 'agent-1' }, prompt: { outcome: 'unknown' } }));
});

function handlePlugin(name, input, s, save, leadPreferences) {
  switch (name) {
    case 'projects.list': return { projects: [s.ref] };
    case 'workspace.agent': return s.main;
    case 'project.settings':
      if (s.failSettings) throw Error('settings unavailable');
      s.project.roles = input.roles;
      if (input.template && !s.project.leadAgents) s.project.leadAgents = leadPreferences(input.template);
      s.project.revision++; save(); return { project: s.project, lead: s.lead };
    case 'project.agent.read': {
      assert.equal(input.full, false);
      const { ref, revision, runId, roles, leadAgents } = s.project;
      return { project: { ref, revision, runId, roles, ...(leadAgents && { leadAgents }), tasks: [], events: [] }, lead: s.lead };
    }
    case 'workspace.message.receipt':
      if (input.runId !== s.main.runId) throw Error('主 Run 不匹配');
      if (!s.project.messages.some(m => m.requestId === input.requestId)) { s.project.messages.push(input); s.project.revision++; save(); }
      return { project: s.project, ...(!s.project.runId ? { queued: '项目还没有主会话，已排队' } : {}) };
  }
  throw Error('Unexpected plugin request ' + name);
}

async function fakeWorkspace(t) {
  const directory = mkdtempSync(path.join(sandbox, 'agentboat-demo-t39-'));
  t.after(() => {
    assert.equal(path.dirname(directory), sandbox);
    assert.match(path.basename(directory), /^agentboat-demo-t39-/);
    rmSync(directory, { recursive: true, force: true });
  });
  const projectDir = path.join(directory, 'agentboat-demo-project'), mainDir = path.join(directory, 'agentboat-demo-main');
  mkdirSync(projectDir); mkdirSync(mainDir);
  const home = path.join(directory, 'home'), log = path.join(directory, 'calls.jsonl'), data = path.join(directory, 'state.json');
  const input = path.join(directory, 'input.json'), fixture = path.join(directory, 'fake-cli.mjs');
  const ref = { id: 'p1', repoId: 'repo1', name: '现有项目', path: projectDir, workspace: 'identity:demo-project', hostId: 'local' };
  const state = { ref, repos: [{ id: ref.repoId, path: projectDir, kind: 'git', worktreeBasePath: directory }],
    main: { runId: 'run_main', session: { handle: 'orca_session_id:demo-main', path: mainDir } },
    project: { ref, revision: 0, runId: '', roles: { design: 'codex', code: 'claude', review: 'codex' }, messages: [], tasks: [], requests: [] } };
  const set = (value = state) => writeFileSync(data, JSON.stringify(value));
  const read = () => JSON.parse(readFileSync(data));
  set();
  writeFileSync(fixture, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const real = cp.execFileSync;
cp.execFileSync = (executable, args, options) => {
  if (executable === process.execPath || executable === 'git') {
    if (args[1] === 'read' && args.includes('--full')) throw Error('workspace must use the short project read');
    return real(executable, args, options);
  }
  if (executable !== 't39-fake-orca') throw Error('Unexpected command ' + executable);
  appendFileSync(process.env.T39_LOG, JSON.stringify(args) + '\\n');
  const s = JSON.parse(readFileSync(process.env.T39_STATE));
  const done = result => JSON.stringify({ ok: true, result });
  const save = () => writeFileSync(process.env.T39_STATE, JSON.stringify(s));
  const arg = key => args[args.indexOf(key) + 1];
  switch (args.slice(0, 2).join(' ')) {
    case 'repo add': return done({ repo: s.repos[0] });
    case 'repo show': return done({ repo: s.repos[0] });
    case 'project setup-update':
      s.ref.name = arg('--display-name');
      if (args.includes('--worktree-base-path')) s.repos[0].worktreeBasePath = arg('--worktree-base-path');
      save(); return done({});
    case 'orchestration run-current': return done({ run: { id: s.main.runId } });
  }
  throw Error('Unexpected Orca command: ' + args.slice(0,2));
};
syncBuiltinESMExports();`);
  const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(fixture).href}`, ORCA_CLI_COMMAND: 't39-fake-orca', ORCA_AGENT_SESSION_ID: 'demo-main', ORCA_TERMINAL_HANDLE: '',
    T39_LOG: log, T39_STATE: data, AGENTBOAT_HOME: home, AGENTBOAT_TEST_ONLY: '1', AGENTBOAT_SANDBOX: sandbox };
  const profile = path.join(directory, 'profile');
  const release = path.join(profile, 'plugins', 'alayaella.agentboat', 'a'.repeat(64));
  for (const file of ['workspace', ...['client', 'cli-bridge', 'orca-cli', 'main-role-card'].map(name => `coordinator/scripts/${name}.mjs`)]) {
    cpSync(path.join(api.root, file), path.join(release, file), { recursive: true });
  }
  for (const file of ['setup.mjs', 'orca-plugin.json']) writeFileSync(path.join(release, file), '{}');
  writeFileSync(path.join(release, '../current'), path.basename(release));
  const { cliBridge } = await import(pathToFileURL(path.join(release, 'coordinator/scripts/cli-bridge.mjs')));
  const host = cliBridge({ panels: { handle() {} } });
  const leadPreferences = id => templateLeadPreferences(JSON.parse(readFileSync(path.join(home, 'templates', id + '.json'))));
  for (const name of ['workspace.agent', 'projects.list', 'project.agent.read', 'project.settings', 'project.lead', 'workspace.message.receipt']) {
    host.api.panels.handle(name, input => {
      appendFileSync(log, JSON.stringify(['installed', name]) + '\n');
      const s = read();
      if (name === 'project.lead') {
        assert.equal(input.startOnly, true);
        assert.equal(input.workspace, s.ref.workspace);
        if (s.bindOnLaunch) {
          s.project.runId = 'run_project'; s.project.revision++; set(s);
          return { binding: { runId: s.project.runId } };
        }
        assert.equal(s.project.runId, '');
        if (s.lead?.takeover?.state === 'uncertain') throw Error('请先核对并取消上一次接管请求');
        s.project.leadAgents ??= leadPreferences(input.template);
        const leadAgents = s.project.leadAgents ?? defaultLeadAgents;
        appendFileSync(log, JSON.stringify(['agent', 'launch', '--agent', leadAgents.primary.agent, '--prompt', path.join(profile, 'agentboat-current', input.introduction)]) + '\n');
        const takeover = s.failLaunch ? { state: 'uncertain', target: { handle: '' }, error: '未确认 agent 收到提示词' }
          : { state: 'waiting', target: { handle: 'orca_session_id:fake-project-lead' } };
        s.lead = { takeover }; s.project.revision++; set(s);
        if (s.loseLaunchReply) throw Error('模拟丢失启动回执');
        return { binding: s.lead, leadAgents };
      }
      return handlePlugin(name, input, s, () => set(s), leadPreferences);
    });
  }
  await host.start();
  t.after(() => host.stop());
  async function command(script, subcommand, payload) {
    writeFileSync(input, JSON.stringify(payload));
    const { stdout } = await promisify(execFile)(process.execPath, [script, subcommand, input],
      { env: { ...env, ORCA_USER_DATA_PATH: profile }, cwd: api.root, windowsHide: true });
    return JSON.parse(stdout);
  }
  return { home, directory, projectDir, state, set, read,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    message: async requestId => (await command('coordinator/scripts/client.mjs', 'message', { projectId: ref.id, requestId, runId: state.main.runId, text: '模拟主人原话' })).result.result,
    workspace: (subcommand, payload) => command('workspace/workspace.mjs', subcommand, payload),
    installedWorkspace: (op, payload) => command(path.join(release, 'workspace/workspace.mjs'), op, payload) };
}

test('messages use native takeover state without a second launch journal', async t => {
  const f = await fakeWorkspace(t);
  const options = ['--agent', 'antigravity'];
  const first = await f.message('message-1');
  assert.equal(first.queued, '项目还没有主会话，已排队');
  assert.deepEqual(first.autoLaunch, { status: 'awaiting-project-binding', projectName: '现有项目', handle: 'orca_session_id:fake-project-lead',
    agent: 'antigravity', reused: false });
  assert.equal(existsSync(path.join(f.home, 'templates/code.json')), true);
  assert.equal(existsSync(path.join(f.projectDir, '.git')), false);
  assert.equal((await f.message('message-2')).autoLaunch.reused, true);
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 1);
  assert.equal(existsSync(path.join(f.home, 'projects/auto')), false);
  assert.equal(existsSync(path.join(f.home, 'requests')), false);
  assert.equal(existsSync(path.join(f.home, 'assignments')), false);
  const expired = f.read(); expired.lead.takeover.state = 'expired'; f.set(expired);
  assert.equal((await f.message('message-3')).autoLaunch.reused, false);
  assert.deepEqual(f.calls().filter(args => args[0] === 'agent').map(args => args.slice(args.indexOf('--agent'), args.indexOf('--prompt'))), [options, options]);
  assert.deepEqual(f.read().project.messages.map(m => m.requestId), ['message-1', 'message-2', 'message-3']);
  assert.deepEqual(f.read().project.roles, f.state.project.roles);
  assert.equal(f.calls().some(args => ['repo add', 'project setup-update'].includes(args.slice(0,2).join(' ')) || args[1] === 'project.settings'), false);
});

test('an in-flight panel takeover keeps a relayed message queued without opening a second project lead', async t => {
  const f = await fakeWorkspace(t);
  f.state.lead = { takeover: { state: 'waiting', target: { handle: 'orca_session_id:fixture-takeover' } } };
  f.set();
  const result = await f.message('during-takeover');
  assert.equal(result.autoLaunch.status, 'awaiting-project-binding');
  assert.equal(result.autoLaunch.handle, 'orca_session_id:fixture-takeover');
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 0);
  assert.equal(f.read().project.messages.length, 1);
});

test('auto launch verifies the main binding, project identity, local directory and workspace', async t => {
  const f = await fakeWorkspace(t);
  const withState = async (requestId, change, reason) => {
    const s = structuredClone(f.state); change(s); f.set(s);
    const result = await f.message(requestId);
    assert.match(result.autoLaunch.reason, reason);
    if (!s.project.runId) assert.equal(result.queued, '项目还没有主会话，已排队');
  };
  await withState('own', s => { s.main.session.path = f.projectDir; }, /自己的目录/);
  await withState('wrong-main', s => { s.main.session.handle = 'orca_session_id:another-main'; }, /已绑定的工作间主 agent/);
  await withState('wrong-id', s => { s.ref.id = 'other'; }, /完整编号/);
  await withState('remote', s => { s.ref.hostId = 'ssh:remote'; }, /本机登记/);
  await withState('bound', s => { s.project.runId = 'run_project'; }, /已绑定/);
  await withState('missing-workspace', s => { s.ref.workspace = ''; }, /当前没有工作区/);
  assert.equal(f.calls().some(args => args[0] === 'agent'), false);
});

test('an uncertain launch preserves the queued message and waits for inspection', async t => {
  const f = await fakeWorkspace(t); f.state.failLaunch = true; f.set();
  assert.match((await f.message('uncertain')).autoLaunch.reason, /未确认 agent 收到提示词/);
  assert.equal((await f.message('next')).autoLaunch.status, 'needs-inspection');
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 1);
  assert.equal(f.read().project.messages.length, 2);
});

test('manual create shares launch defaults and the same pending-project guard', async t => {
  const f = await fakeWorkspace(t);
  writeFileSync(path.join(f.projectDir, 'owner.txt'), 'existing content');
  const lead = await f.workspace('create', { requestId: 'manual-create', path: f.projectDir, name: 'agentboat-demo-existing', source: { kind: 'existing' } });
  assert.equal(lead.agent, 'antigravity'); assert.equal(lead.model, undefined); assert.equal(lead.effort, undefined);
  assert.equal(lead.handle, 'orca_session_id:fake-project-lead');
  const { roles, leadAgents } = f.read().project;
  assert.deepEqual(roles, { design: 'codex', code: 'codex', review: 'codex' });
  assert.equal(leadAgents, undefined);
  assert.equal((await f.message('after-manual')).autoLaunch.reused, true);
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 1);
  assert.deepEqual(readdirSync(f.projectDir), ['owner.txt']);
  assert.equal(readFileSync(path.join(f.projectDir, 'owner.txt'), 'utf8'), 'existing content');
});

test('installed create resumes settings and reads the native pending binding through the local bridge', async t => {
  const f = await fakeWorkspace(t), workspace = f.installedWorkspace;
  const input = { requestId: 'installed-create', path: f.projectDir, name: 'agentboat-demo-bridge', source: { kind: 'existing' } };
  execFileSync('git', ['init', '--quiet'], { cwd: f.projectDir });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { cwd: f.projectDir });
  f.state.failSettings = true; f.set();
  await assert.rejects(workspace('create', input), /settings unavailable/);
  await assert.rejects(workspace('create', { ...input, name: input.name + '-other' }), /不同的立项输入/);
  const file = path.join(f.home, 'projects', input.requestId + '.json');
  const failed = JSON.parse(readFileSync(file));
  assert.equal(failed.stage, 'needs-inspection');
  delete failed.projectId; // v0.1.20 recorded only the registration receipt.
  writeFileSync(file, JSON.stringify(failed));
  const state = f.read(); state.failSettings = false; f.set(state);
  const created = await workspace('create', input);
  assert.equal(created.stage, 'awaiting-project-binding');
  const resumed = await workspace('create', input);
  assert.equal(resumed.stage, 'awaiting-project-binding');
  assert.equal(resumed.handle, created.handle);
  assert.equal(resumed.reused, true);
  const prompts = f.calls().filter(args => args.includes('--prompt')).map(args => args[args.indexOf('--prompt') + 1]);
  assert.equal(prompts.length, 1);
  for (const prompt of prompts) {
    assert.match(prompt, /agentboat-current/);
    assert.ok(!prompt.includes('a'.repeat(64)));
  }
  const calls = f.calls().map(args => args.slice(0, 2).join(' '));
  for (const once of ['repo add', 'project setup-update', 'agent launch'])
    assert.equal(calls.filter(call => call === once).length, 1, once);
  assert.equal(calls.filter(call => call === 'installed project.settings').length, 2);
});

test('legacy create journal closes against a manually bound folder project', async t => {
  const f = await fakeWorkspace(t);
  const input = { requestId: 'legacy-create', path: f.projectDir, name: 'agentboat-demo-folder', source: { kind: 'existing' } };
  f.state.ref.name = input.name;
  f.state.repos[0].kind = 'folder';
  f.state.project.runId = 'run_manually_bound';
  f.state.project.roles = { design: 'antigravity', code: 'codex', review: 'codex' };
  f.set();
  const file = path.join(f.home, 'projects', input.requestId + '.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ input, requestId: input.requestId, stage: 'needs-inspection',
    registered: { repo: f.state.repos[0] }, error: 'plugin_not_found' }));
  const result = await f.workspace('create', input);
  assert.equal(result.stage, 'already-bound');
  assert.equal(result.runId, f.state.project.runId);
  assert.equal(result.rolesMatchTemplate, false);
  assert.deepEqual(f.read().project.roles, f.state.project.roles);
  assert.deepEqual(JSON.parse(readFileSync(file)), result);
  assert.deepEqual(await f.workspace('create', input), result);
  assert.deepEqual(f.calls().map(args => args[0] === 'installed' ? args[1] : args.slice(0, 2).join(' ')),
    ['repo show', 'projects.list', 'project.agent.read', 'repo show', 'projects.list', 'project.agent.read']);
});

test('create resumes against an uncertain native launch without resending', async t => {
  const f = await fakeWorkspace(t);
  f.state.failLaunch = true; f.set();
  const input = { requestId: 'uncertain-create', path: f.projectDir, name: 'agentboat-demo-uncertain', source: { kind: 'existing' } };
  assert.equal((await f.workspace('create', input)).stage, 'needs-inspection');
  assert.equal((await f.workspace('create', input)).stage, 'needs-inspection');
  assert.equal(existsSync(path.join(f.home, 'projects/auto')), false);
  for (const once of ['repo add', 'project setup-update', 'agent launch']) {
    assert.equal(f.calls().filter(args => args.slice(0, 2).join(' ') === once).length, 1, once);
  }
});

test('new directories retain skill initialization and custom template launch settings', async t => {
  const f = await fakeWorkspace(t);
  const destination = path.join(f.directory, 'agentboat-demo-new');
  f.state.ref.path = destination; f.state.repos[0].path = destination; f.set();
  const mainAgent = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  mkdirSync(path.join(f.home, 'templates'), { recursive: true });
  writeFileSync(path.join(f.home, 'templates/custom.json'), JSON.stringify({ ...code, id: 'custom', mainAgent, backupAgent: null }));
  const input = { requestId: 'new-create', template: 'custom', path: destination, name: 'agentboat-demo-new', source: { kind: 'empty' } };
  const result = await f.workspace('create', input);
  assert.equal(result.agent, mainAgent.agent);
  assert.equal(result.model, mainAgent.model);
  assert.equal(result.effort, mainAgent.effort);
  assert.equal(readFileSync(path.join(destination, '.agents/skills/.gitattributes'), 'utf8'), '* -text\n');
  assert.equal(existsSync(path.join(destination, '.agentboat/skill-proposals')), true);
  assert.deepEqual(f.read().project.leadAgents, { primary: mainAgent, backup: null });
  await f.workspace('create', input);
  assert.equal(f.calls().filter(args => args[1] === 'project.settings').length, 1);
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 1);
});

test('a lost startup reply and a binding race are resolved from native state', async t => {
  const f = await fakeWorkspace(t);
  f.state.loseLaunchReply = true; f.set();
  const result = await f.message('lost-reply');
  assert.equal(result.autoLaunch.status, 'awaiting-project-binding');
  assert.equal(result.autoLaunch.handle, 'orca_session_id:fake-project-lead');
  assert.equal((await f.message('after-lost-reply')).autoLaunch.reused, true);
  const bound = structuredClone(f.state); bound.bindOnLaunch = true; f.set(bound);
  assert.equal((await f.message('bound-during-launch')).autoLaunch.status, 'already-bound');
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 1);
});

test('only the last old auto journal without native proof blocks a new launch', async t => {
  const f = await fakeWorkspace(t);
  const logDir = path.join(f.home, 'projects/auto/p1');
  mkdirSync(logDir, { recursive: true });
  const file = path.join(logDir, '1.json');
  const original = JSON.stringify({ stage: 'needs-inspection', at: '2000-01-01T00:00:00Z', mainAgent: { agent: 'codex' } });
  writeFileSync(file, original);
  assert.match((await f.message('legacy-unconfirmed')).autoLaunch.reason, /旧项目主会话启动结果待核对/);
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 0);
  writeFileSync(path.join(logDir, '2.json'), JSON.stringify({ stage: 'delegated-to-takeover' }));
  assert.equal((await f.message('legacy-settled')).autoLaunch.status, 'awaiting-project-binding');
  assert.deepEqual(readdirSync(logDir), ['1.json', '2.json']);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('an old create launch without native proof is retained and never resent', async t => {
  const f = await fakeWorkspace(t);
  const input = { requestId: 'old-launch', path: f.projectDir, name: 'agentboat-demo-old-launch', source: { kind: 'existing' } };
  f.state.ref.name = input.name; f.set();
  const file = path.join(f.home, 'projects', input.requestId + '.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ input, requestId: input.requestId, projectId: 'p1', stage: 'needs-inspection',
    registered: { repo: f.state.repos[0] }, launchAttempted: true }));
  await assert.rejects(f.workspace('create', input), /已有启动记录/);
  assert.equal(JSON.parse(readFileSync(file)).launchAttempted, true);
  assert.equal(f.calls().filter(args => args[0] === 'agent').length, 0);
});

test('init preserves old dispatch provenance while the removed command cannot start work', async t => {
  const f = await fakeWorkspace(t);
  const files = [path.join(f.home, 'assignments/old.json'), path.join(f.projectDir, '.agentboat/assignments/old-source.md')];
  for (const file of files) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, 'original evidence'); }
  await f.workspace('init', {});
  await assert.rejects(f.workspace('dispatch', {}), /用法/);
  assert.equal(api.dispatch, undefined);
  for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'original evidence');
  assert.deepEqual(f.calls(), []);
});
