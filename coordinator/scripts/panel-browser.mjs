import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));

const { build } = await import('esbuild');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright-core');
await fs.mkdir('.orca/local-test', { recursive: true });
await build({ entryPoints: ['src/panel-page.ts'], outfile: '.orca/local-test/panel.js', bundle: true, platform: 'browser', format: 'esm' });
const draftModel = (await build({ entryPoints: ['src/feedback-drafts.ts'], bundle: true, format: 'iife', globalName: 'draftModel', write: false })).outputFiles[0].text;
const tokens = await fs.readFile(new URL('./panel-theme-fixture.css', import.meta.url), 'utf8');
let httpSummaryOk = false;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const files = { '/panel': 'src/panel.html', '/panel.css': 'src/panel.css', '/assets/Geist.woff2': 'src/assets/Geist.woff2', '/panel-page.ts': '.orca/local-test/panel.js' };
    if (url.pathname === '/fixture-http-summary.png') {
      // A broken image exercises the decode error path without a browser network error.
      if (!httpSummaryOk) { res.writeHead(200, { 'Content-Type': 'image/png' }).end('invalid'); return; }
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=', 'base64')); return;
    }
    if (url.pathname === '/assets/pdf/pdf.min.mjs' || url.pathname === '/assets/pdf/pdf.worker.min.mjs') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await fs.readFile('node_modules/pdfjs-dist/build/' + path.basename(url.pathname))); return;
    }
    if (url.pathname === '/assets/pdf/wasm/openjpeg_nowasm_fallback.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await fs.readFile('node_modules/pdfjs-dist/wasm/openjpeg_nowasm_fallback.js')); return;
    }
    if (!files[url.pathname]) { res.writeHead(404).end(); return; }
    let data = await fs.readFile(files[url.pathname]);
    if (url.pathname === '/panel') data = data.toString().replace('</head>', `<style>${tokens}</style></head>`);
    res.setHeader('Content-Type', url.pathname.endsWith('.ts') ? 'text/javascript' : url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.woff2') ? 'font/woff2' : 'text/html');
    res.end(data);
  } catch (e) { res.writeHead(500).end(e.message); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
const errors = [], external = [], results = [];
const test = async (name, work) => { try { await work(); } catch (e) { console.error(name, await page.locator('.dock .toast').allTextContents()); throw e; } results.push(name); console.log('PASS', name); };
let page;
async function setup(options = {}, hub) {
  await page?.close(); page = await browser.newPage({ viewport: { width: options.width ?? 400, height: 900 } });
  if (options.clock) await page.clock.install();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(4500);
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === `http://127.0.0.1:${server.address().port}`) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  if (hub) await page.exposeFunction('sharedSheets', input => hub.evaluate(input => {
    if (input.change) fixtureDraftModel.applyDelta(window.sheets,input.change);
    return structuredClone(window.sheets);
  },input));
  await page.addInitScript({content:draftModel + ';globalThis.fixtureDraftModel = draftModel;'});
  await page.addInitScript(({ options }) => {
    const clone = x => structuredClone(x), now = Date.now(), events = {}, stored = options.stored ?? {};
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))), byte => byte.toString(16).padStart(2,'0')).join('');
    const isJson = (value, seen = new Set()) => {
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
      if (typeof value === 'number') return Number.isFinite(value);
      if (typeof value !== 'object' || seen.has(value) || ![Object.prototype, Array.prototype].includes(Object.getPrototypeOf(value))) return false;
      const next = new Set(seen).add(value);
      return (Array.isArray(value) ? Array.from(value) : Object.values(value)).every(v => isJson(v, next));
    };
    const acceptance = id => ({ id, title: '成果 ' + id, details: '核对布局和内容', artifactIds: [], revision: 1, status: 'pending', history: [], fingerprint: 'version-1-' + id });
    const task = { id: 't1', title: '页面交付', goal: '完成页面', progress: '已交付', phase: 'ready', executions: [], artifacts: [], acceptance: [acceptance('a1'), acceptance('a2')], decisions: [], updatedAt: new Date().toISOString(), sourceIds: [] };
    const project = options.feedbackProject ?? { version: 1, ref: { id: 'p1', name: '示例项目', hostId: 'local', repoId: 'repo', workspace: 'id:repo', path: '/example' }, revision: 2, runId: 'run_project', roles: { design: 'claude', code: 'codex', review: 'codex' }, tasks: [task], events: [], deliveries: [], requests: [] };
    const projects = options.empty ? [] : [project];
    if (options.empty) project.tasks = [];
    if (options.projectUnbound) { project.runId = ''; project.tasks = []; }
    if (options.feedbackDecisions) project.tasks.push({ ...clone(task), id: 'd1', title: '设计决定', phase: 'working', acceptance: [],
      decisions: [{ id: 'direction', question: '采用哪个方案？', options: ['方案甲', '方案乙'], presentationRevision: 2, history: [] }] });
    if (options.mixedTask) {
      task.acceptance = [acceptance('a1')];
      task.artifacts = [{ id: 'doc', label: '核对说明', version: 'v1', url: '/example/review.md' }];
      task.acceptance[0].artifactIds = ['doc'];
      task.decisions = [{ id: 'choice', question: '如何发布？', options: ['一起发布'], history: [] }];
    }
    if (options.inboxBatch) {
      const other = clone(project);
      Object.assign(other.ref, { id: 'p2', name: '移动项目' });
      other.tasks = [{ ...clone(task), id: 't2', title: '移动端交付', acceptance: [acceptance('b1')] }];
      if (options.artifacts) {
        other.tasks[0].artifacts = [
          { id: 'md', label: '设计文档', version: 'v1', url: '/example/docs/design.md', registeredAt: '2025-03-01' },
          { id: 'html', label: '样稿 v9', version: 'v9', url: '/example/docs/preview.html' },
          { id: 'web', label: '网页预览', version: 'v1', url: 'https://example.com/preview' },
        ];
        other.tasks[0].acceptance[0].artifactIds = ['md', 'html', 'web'];
      }
      projects.push(other);
      project.tasks.push({ ...clone(task), id: 't3', title: '动效交付', acceptance: [acceptance('a3')] },
        { ...clone(task), id: 'd1', title: '设计决定', phase: 'working', acceptance: [], decisions: [{ id: 'd1', question: options.designQuestion ?? '选择方案', options: ['方案一'], history: [] }] });
    }
    if (options.blocked) project.tasks.push({ ...clone(task), id: 'blocked', title: '等待补建', phase: 'blocked', blockedRevision: 2, acceptance: [] });
    const p = (id, relation, status = 'connected') => ({ id, name: '工作间 ' + id, workspaceId: 'ws-' + id, state: status === 'pending' ? 'pending' : 'active', relation, sharingSet: false, status, scope: 'none', projectIds: [], lastSyncAt: new Date(now - 100000).toISOString(), receivedAt: new Date(now).toISOString(),
      ...(status === 'connected' ? { report: { scope: 'details', mainAgent: { agent: 'codex', title: '对方统筹会话', online: 'online', activity: {state:'work', since:now-300000} }, projects: [{ id: 'remote-p', name: '开放的项目', updatedAt: new Date().toISOString(), pending: 0, counts: { blocked: 1 },
        tasks: [{ title: '受阻任务', phase: 'blocked', state: 'blocked', blockedPending: true, decisions: [], acceptance: [] }], activity: { truncated: true, agents: [
          { agent: 'claude', role: 'session', state: 'need', title: '等待确认设计', since: now - 60_000 },
          { agent: 'codex', role: 'worker', state: 'work', title: '正在检查布局', taskTitle: '核对布局', since: now - 180_000 },
          { agent: 'codex', role: 'worker', state: 'done', title: '页面检查完成', since: now - 360_000 }
        ] } }] } } : {}) });
    const links = { version: 1, revision: 1, workspaceId: 'self', name: '我的工作间', enabled: false, host: '127.0.0.1', port: 0, publicUrl: '', tls: false, listening: '', error: '', ...options.listener, peers: [p('up', 'above'), p('down', 'below'), p('off', 'below', 'offline'), p('side', 'peer'), p('free', undefined), p('pending', undefined, 'pending')] };
    if (options.delegatedFeedback) {
      const project = links.peers[0].report.projects[0];
      Object.assign(project, { id: 'p1', name: '对方示例项目', feedback: { revision: 4, tasks: [
        { id: 't1', title: '对方页面交付', phase: 'ready', decisions: [], acceptance: [{ ...acceptance('remote-a'), artifactIds: ['local', 'web'] }], artifacts: [
          { id: 'local', label: '设计原稿', version: 'v1', url: '', registeredAt: '2025-03-01' }, { id: 'web', label: '网页预览', version: 'v1', url: 'https://example.com/preview' }] },
        { id: 'remote-d', title: '对方设计决定', phase: 'working', decisions: [{ id: 'option', question: '采用哪个设计？', options: ['浅色'] }], acceptance: [], artifacts: [] },
      ] } });
      if (options.peerProjectPage) {
        const second = clone(project.feedback.tasks[0]);
        second.artifacts = second.artifacts.filter(a => a.id === 'web');
        second.acceptance[0].artifactIds = ['web'];
        project.feedback.tasks.push({ ...second, id: 'second', title: '对方图标交付' });
      }
      project.tasks = project.feedback.tasks.map(t => ({ title: t.title, phase: t.phase, state: t.phase === 'ready' ? 'review' : 'decision',
        decisions: t.decisions.map(d => d.question), acceptance: t.acceptance.map(a => a.title) }));
      project.pending = project.tasks.length;
      if (options.offlinePeer) {
        const peer = links.peers[0];
        peer.status = 'offline'; peer.offlineFeedback = peer.report.projects; delete peer.report;
      }
    }
    const live = { ok: true, at: now, agents: [{ id: 'agent-need', projectId: 'p1', agent: 'codex', role: 'worker', state: 'need', rawState: 'waiting', verified: true, title: '等批准', taskTitle: '页面交付', last: '等待用户批准', since: now - 60000, workspaceId: 'identity:project-workspace', terminalId: 'term-need' }, { id: 'agent-work', projectId: 'p1', agent: 'claude', role: 'session', state: 'work', rawState: 'working', verified: false, title: '正在工作', last: '正在处理', since: now - 20000 }] };
    if (options.visualV3) {
      links.name = 'AlayaBook';
      links.peers = [p('mac', 'below'), p('studio', 'peer', 'offline'), p('design', undefined, 'pending')];
      links.peers.forEach((peer, i) => { peer.name = ['AlayadeMac', '工作室', '设计工作间'][i]; });
      project.ref.name = 'TopLords';
      task.title = '项目面板交付';
      task.artifacts = ['界面设计说明.md', '布局预览.html', 'Windows 安装包.zip', '测试报告.pdf'].map((label, i) =>
        ({ id: 'file-' + i, label, version: 'v0.3.0', url: '/example/' + label }));
      task.acceptance = [{ ...acceptance('a1'), title: '工作间面板', artifactIds: task.artifacts.map(a => a.id),
        details: [
          '## 交付核对', '请在 **浅色和深色** 主题下检查面板。', '切换主题后，已展开的说明应保持原样。',
          '', '1. 打开设置，检查五个分组的标题和连接状态。', '2) 拖动分栏，确认 `TopLords` 的任务标题保持单行。',
          '', '| 文件 | 压缩前 | 压缩后 | 节省 | 状态 |', '| :--- | ---: | ---: | ---: | :---: |',
          '| [源码](src/main.ts) | 128 | 96 | 32 | 完成 |',
          '', '完整记录见 [测试报告](https://example.org/reports/panel)。', 'https://example.org/agentboat/reports/v0.3.0/layout-and-keyboard-navigation/acceptance/desktop/light-and-dark'
        ].join('\n') }];
      const other = clone(project);
      Object.assign(other.ref, { id: 'p2', name: 'AgentBoat' });
      other.tasks = [];
      projects.push(other);
      live.agents = ['整理项目资源并核对引用', '检查多语言界面与导航'].map((title, i) => ({
        ...live.agents[1], id: 'long-' + i, agent: 'codex', since: now - (19 - i * 6) * 60000,
        title: title + '，逐项确认不同窗口宽度下的文字排版、状态标签和操作按钮，记录每个页面的测试结果并提供可供复核的截图与完整修改说明。'
      }));
      live.agents.push({ ...live.agents[0], id: 'generic', agent: 'antigravity', projectId: 'p2', title: '会话', state: 'need', since: now });
    }
    if (options.inboxResume) {
      links.name = 'AlayaBook'; live.agents = [];
      project.ref.name = 'AgentBoat'; task.title = '附属机器工具服务';
      task.acceptance.push(acceptance('a4'), acceptance('a5'));
      project.tasks.find(t => t.id === 't3').title = '飞书接到主 agent';
      project.tasks.find(t => t.id === 'd1').title = 'DrivingCoach 视觉改版与图集换图流程';
      project.tasks.push({ ...clone(task), id: 't4', title: '项目内沉淀和共享 skill', acceptance: [acceptance('a6')] });
      projects[1].tasks[0].title = 'AgentBoat Windows v0.1.46 整包更新';
    }
    if (options.empty || options.projectUnbound) live.agents = [];
    if (options.twoWaitingAgents) live.agents.push({ id: 'agent-chat', projectId: 'p1', agent: 'claude', role: 'session', state: 'need', title: '等待设计决定', since: now - 120000, workspaceId: 'identity:chat-workspace' });
    const workspace = { revision: 1, runId: options.unbound ? '' : 'run_main', ...(!options.unbound ? { session: { handle: 'main', agent: 'claude', title: '统筹会话', online: 'online' } } : {}) };
    const hermes = { id: 'hermes', type: 'a2a', name: 'Hermes', enabled: true, state: options.connected ? 'connected' : 'unchecked', message: '' };
    if (options.bot) workspace.bot = { id: 'current', name: '当前 bot', agent: 'codex', reason: 'Claude 额度已用完', recoveryAt: now + 3600000, soul: { home: '/fixture/bots/current', backup: '/fixture/plugin-data/bot-soul-backups/original.md' } };
    if (options.coldMain) workspace.session.online = 'unknown';
    const availableAgents = options.availableAgents ?? ['Claude', 'Codex', 'Antigravity'].map(name => ({ id: name.toLowerCase(), name, default: name === 'Claude' }));
    const sessions = ['甲', '乙'].map((name, i) => ({ handle: 'session-' + i, title: name + '会话', workspace: 'identity:test', workspaceName: '示例工作区', path: '/test/工作区 with spaces', agent: i ? 'codex' : 'claude', online: 'online' }));
    const projectSessions = [{ ...sessions[0], handle: 'project-session-0', title: '当前设计会话' },
      { ...sessions[1], handle: 'project-session-1', title: '编码会话' },
      { ...sessions[1], handle: 'project-session-2', title: '审查会话', agent: 'opencode' }];
    const binding = p => ({ ...(p.backup ? { backup: p.backup } : {}), revision: p.revision, runId: p.runId, ...(p.runId && p.activeSession ? { session: p.activeSession } : {}), ...(p.takeover ? { takeover: p.takeover } : {}) });
    if (options.projectLead || options.legacyCodexLead) project.activeSession = projectSessions[options.legacyCodexLead ? 1 : 0];
    if (options.projectBackupRecovery) {
      project.activeSession = { ...projectSessions[0], agent: 'codex' };
      projectSessions[1] = { ...projectSessions[1], agent: 'antigravity', title: '代管会话' };
      project.backup = { primary: project.activeSession.handle, handle: projectSessions[1].handle, agent: 'antigravity', phase: 'active' };
    }
    const leadDefaults = { primary: { agent: options.legacyCodexLead ? 'antigravity' : 'codex' }, backup: { agent: 'antigravity' } };
    const registered = () => projects.filter(p => !window.fixture.removedProjects?.includes(p.ref.id));
    const attention = () => registered().flatMap(p => p.tasks.flatMap(t => {
      const base = { projectId: p.ref.id, taskId: t.id, title: t.title };
      const withTime = at => (at ? { submittedAt: at } : {});
      return [
        ...t.decisions.filter(d => t.phase !== 'paused' && d.answer === undefined).map(d => ({ ...base, kind: 'decision', itemId: d.id, summary: d.question, signature: JSON.stringify([d.question, d.options]), ...withTime(d.presentedAt || t.submittedAt || t.updatedAt || undefined), presentationRevision: d.presentationRevision })),
        ...t.acceptance.filter(a => t.phase === 'ready' && a.status === 'pending').map(a => ({ ...base, kind: 'review', itemId: a.id, summary: a.title, itemRevision: a.revision, fingerprint: a.fingerprint, ...withTime(a.submittedAt || t.submittedAt || t.updatedAt || undefined) })),
        ...t.acceptance.filter(a => a.status === 'changes_requested').map(a => ({ ...base, kind: 'rework', itemId: a.id, summary: a.history.at(-1)?.note || a.title, ...withTime(a.history.at(-1)?.at || a.submittedAt || t.updatedAt || undefined) })),
        ...(t.phase === 'blocked' && t.blockedStatus !== 'discarded' ? [{ ...base, kind:'blocked', itemId:t.id, summary:t.progress, itemRevision: t.blockedRevision ?? 0, replied:t.blockedStatus === 'replied', ...withTime(t.submittedAt || t.updatedAt || undefined) }] : []),
      ];
    }));
    if (options.longInbox) {
      const a = live.agents[0];
      live.agents.push(...Array.from({ length: 30 }, (_, i) => ({ ...a, id: 'long-' + i, title: '待回复 ' + (i + 1) })));
      task.acceptance.push(...Array.from({ length: 10 }, (_, i) => acceptance('long-' + i)));
    }
    const calls = [];
    const feedbackFiles = options.feedbackFiles ?? {};
    window.fixture = { project, projects, links, live, workspace, calls, hostCalls: [], stored, workspaceTarget: { workspaceId: 'identity:project-workspace', multipleConversations: true }, emit: (projectId = '') => events['project.changed']?.({ projectId }), openWorkspace: () => events['workspace.open']?.({}), race: false, prune: () => { task.acceptance[0].revision++; task.acceptance[0].fingerprint = 'new-version'; project.revision++; } };
    window.fixture.emitAgents = () => events['workspace.agentsChanged']?.({});
    window.fixture.emitDrafts = () => events['panel.draftsChanged']?.({});
    window.fixture.projectSessions = projectSessions;
    window.fixture.feedbackFiles = feedbackFiles;
    if (options.firstSetup) window.fixture.setup = {
      paths: ['/fixture/.agents/skills/agentboat-workspace', '/fixture/custom-codex/hooks.json'],
      backupRoot: '/fixture/.agentboat/backups', codexHooks: '/fixture/custom-codex/hooks.json', codexHome: '/fixture/custom-codex', confirmation: 'a'.repeat(64)
    };
    const applyFixtureSetup = confirmation => {
      const setup = window.fixture.setup;
      if (!setup?.confirmation || setup.confirmation !== confirmation) throw Error('请确认首次设置路径');
      if (window.fixture.failSetup) {
        window.fixture.failSetup = false;
        throw Error('写入失败：' + setup.codexHooks + '\n备份位置：' + setup.backupRoot + '/setup-retry');
      }
      const completed = setup.paths;
      delete setup.confirmation;
      setup.paths = [];
      return { completed };
    };
    if (options.ownerQuestion) window.fixture.questions = [{ id: 'msg_owner', projectId: 'p1', runId: project.runId, from: 'dispatch:worker-example',
      title: '请登录测试面板', body: '请登录测试面板\n在测试浏览器打开示例页面', at: now - 11 * 60_000 }];
    if (options.ownerReport) window.fixture.reports = [{ id: 'msg_report', projectId: 'p1', runId: project.runId, from: 'dispatch:fixture',
      title: '页面已交付', body: '页面已交付\n执行者核对了布局', at: now - 31 * 60_000, report: { id: 'msg_report', taskId: 'orca-task' } }];
    if (options.boundMainFolder) {
      project.ref.name = '主会话目录';
      workspace.session.title = '工作间主会话';
      window.fixture.removedProjects = [project.ref.id];
    }
    window.orca = { files: { saveAs: async ({ suggestedName, data }) => {
      calls.push({ name: 'files.saveAs', input: { suggestedName, data: new TextDecoder().decode(data) } }); return { status: 'saved' };
    } }, shell: { openExternal: async url => { calls.push({ name: 'shell.openExternal', input: url }); return { opened: true }; } }, storage: { get: async k => clone(stored[k] ?? null), set: async (k, v) => { stored[k] = clone(v); }, delete: async k => { delete stored[k]; } }, plugin: { on: (name, callback) => { events[name] = callback; return { dispose() {} }; }, request: async (name, input, config) => {
      if (input !== undefined && !isJson(input)) throw Error('input: Invalid input');
      calls.push({ name, input: clone(input) });
      if (name === 'panel.feedbackState') {
        if (window.sharedSheets) return window.sharedSheets(input);
        const sheets = clone(stored['panel.feedbackState'] || {});
        if (input.change) {
          if (window.fixture.failPrepare && input.change.attempt?.value?.input) { window.fixture.failPrepare = false; throw Error('请求记录未保存'); }
          globalThis.fixtureDraftModel.applyDelta(sheets, input.change); stored['panel.feedbackState'] = sheets;
        }
        return clone(sheets);
      }
      if (name === 'panel.feedbackFile') {
        const { file, data, offset } = input;
        if (data === null) delete feedbackFiles[file.id];
        else {
          feedbackFiles[file.id] ??= {};
          feedbackFiles[file.id][offset] = data;
        }
        return { saved: true };
      }
      if (name === 'panel.feedbackDraftFile') {
        const file = stored['panel.feedbackState'][input.projectId]?.entries?.[input.key]?.attachments?.find(f => f.id === input.attachmentId);
        if (!file || !Object.hasOwn(feedbackFiles, file.id)) throw Error('这份附件不属于指定草稿');
        return input.offset === undefined ? { ...file, type: 'text/plain' } : feedbackFiles[file.id][input.offset];
      }
      if (name === 'project.feedbackFile') {
        const task = project.tasks.find(t => t.id === input.taskId);
        const file = (input.kind === 'decision' ? task?.decisions : task?.acceptance)?.find(a => a.id === input.itemId)?.history
          .find(h => h.revision === input.itemRevision)?.attachments?.find(f => f.id === input.attachmentId);
        if (input.projectId !== project.ref.id || !file || !Object.hasOwn(feedbackFiles, file.id)) throw Error('附件不属于本次反馈');
        return input.offset === undefined ? { ...file, type: file.name.endsWith('.png') ? 'image/png' : 'text/plain' } : feedbackFiles[file.id][input.offset];
      }
      if (name === 'workspace.overview' && window.fixture.delayOverview) await new Promise(resolve => { window.fixture.finishOverview = resolve; });
      if (name === 'workspace.overview' && window.fixture.overviewFailures > 0) {
        window.fixture.overviewFailures--;
        throw Error('fixture overview unavailable');
      }
      if (name === 'workspace.overview') return clone({ workspace, versionLabel: options.versionLabel ?? '版本未知', projects: [...registered().map(p => ({ ref: p.ref, revision:p.revision, counts: { review: p.tasks.filter(t => t.phase === 'ready' && t.acceptance.some(a => a.status === 'pending')).length }, agents: [], bound: true, updatedAt: '' })), ...(options.manyProjects ? Array.from({ length: 13 }, (_, i) => ({ ref: { ...project.ref, id: 'p' + (i + 2), name: '项目 ' + (i + 2) }, counts: { working: options.idleProjects ? 0 : 1 }, agents: [], bound: true, updatedAt: '' })) : [])], hidden: [], attention: attention(), questions: window.fixture.questions ?? [], reports: window.fixture.reports ?? [], links, connections: options.hermes ? [hermes] : [], machines: [{ id: 'local', name: '主机', role: 'host' }] });
      if (name === 'workspace.agents' && options.holdAgents) await new Promise((resolve, reject) => {
        window.fixture.agentTimeout = () => reject(Error('workspace.agents timed out after 30000ms'));
      });
      if (name === 'workspace.agents') return clone({ ...live, agents: live.agents.filter(a => !window.fixture.removedProjects?.includes(a.projectId)) });
      if (name === 'workspace.agent.open') {
        const agent = live.agents.find(a => a.id === input.id && a.state === 'need');
        if (!agent) throw Error('已不需要你处理');
        window.fixture.hostCalls.push(agent.terminalId ? { method: 'terminal.focus', terminalId: agent.terminalId } : { method: 'workspace.open', workspaceId: agent.workspaceId });
        return { opened: true, focusedTerminal: !!agent.terminalId };
      }
      if (name === 'project.read' || name === 'project.task') {
        if (window.fixture.failRead === input.projectId) { delete window.fixture.failRead; throw Error('模拟读取错误'); }
        if (window.fixture.removedProjects?.includes(input.projectId)) throw Error('项目已从 Orca 移除');
        if (window.fixture.delayProject === input.projectId) {
          delete window.fixture.delayProject;
          await new Promise(r => { window.fixture.finishRead = r; });
        }
        const p = projects.find(p => p.ref.id === input.projectId);
        if (name === 'project.task') return clone(p?.tasks.find(t => t.id === input.taskId) ?? null);
        return clone({ project: p ?? null, lead: p ? binding(p) : undefined, projects: projects.map(p => p.ref), workspaceTarget: window.fixture.workspaceTarget });
      }
      if (name === 'lead.retry') {
        const target = input.projectId ? projects.find(p => p.ref.id === input.projectId) : workspace;
        if (!input.confirm || target.revision !== input.revision || target.backup?.phase !== 'failed') throw Error('无法重新开备用');
        target.backup = { ...target.backup, phase: 'standby', problem: undefined, handle: 'backup' };
        target.revision++;
        return { accepted: true };
      }
      if (name === 'project.settings') {
        const p = projects.find(p => p.ref.id === input.projectId);
        if (p.revision !== input.revision) throw Error('项目已更新');
        if (input.roles) p.roles = input.roles;
        if (input.leadAgents) p.leadAgents = { ...p.leadAgents, ...input.leadAgents };
        p.revision++;
        return clone({ project: p });
      }
      if (name === 'project.lead' || name === 'project.lead.unbind') {
        const p = projects.find(p => p.ref.id === input.projectId);
        if (name === 'project.lead.unbind') {
          if (p.revision !== input.revision) throw Error('项目已更新');
          p.runId = ''; p.revision++; delete p.activeSession; delete p.backup; delete p.takeover;
        }
        const backupPrimaryUnavailable = () => p.backup?.phase === 'active' && p.activeSession?.online === 'offline';
        if (input.mode) {
          if (p.revision !== input.revision) throw Error('项目已更新');
          if (window.fixture.delayProjectSwitch) {
            window.fixture.delayProjectSwitch = false;
            await new Promise(r => { window.fixture.finishProjectSwitch = r; });
          }
          p.revision++;
          if (input.mode === 'cancel') delete p.takeover;
          else if (input.mode === 'promote') {
            if (!backupPrimaryUnavailable()) throw Error('原主会话仍可能接回 Run');
            p.activeSession = projectSessions.find(s => s.handle === p.backup.handle);
            delete p.backup;
            delete p.takeover;
          }
          else if (options.direct) {
            p.runId = 'run_direct'; delete p.takeover; delete p.backup;
            p.activeSession = input.mode === 'new' ? { ...projectSessions[1], agent: input.agent || 'codex' } : projectSessions.find(s => s.handle === input.handle);
          }
          else p.takeover = { id: String(p.revision), target: input.mode === 'new' ? { title: '新的 ' + (input.agent || 'codex') + ' 会话' } : projectSessions.find(s => s.handle === input.handle),
            state: 'waiting', backupAgent: options.backupAgent, expiresAt: new Date(Date.now() + 600000).toISOString() };
        }
        const workspaceError = window.fixture.workspaceTarget.error;
        return clone({ binding: binding(p), leadAgents: { ...leadDefaults, ...p.leadAgents },
          availableAgents: workspaceError ? [] : availableAgents, roleAgents: availableAgents,
          sessions: workspaceError ? [] : projectSessions.filter(s => s.handle !== p.activeSession?.handle || p.activeSession.online === 'online'),
          ...(backupPrimaryUnavailable() ? { backupPrimaryUnavailable: true } : {}), ...(workspaceError ? { workspaceError } : {}) });
      }
      if (name === 'project.expireArtifact') {
        const p = projects.find(p => p.ref.id === input.projectId);
        if (!p || input.revision !== p.revision) throw Error('项目已更新');
        p.tasks.find(t => t.id === input.taskId).artifacts.find(a => a.id === input.artifactId).expired = true;
        p.revision++;
        return clone({ project: p });
      }
      if (name === 'workspace.linkArtifact') {
        if (window.fixture.artifactError) throw Error(window.fixture.artifactError);
        if (window.fixture.previewErrors?.[input.artifactId]) throw Error(window.fixture.previewErrors[input.artifactId]);
        if (input.offset === undefined && window.fixture.delayPreview?.[input.artifactId]) {
          delete window.fixture.delayPreview[input.artifactId];
          await new Promise(resolve => { window.fixture.finishPreview = resolve; });
        }
        if (window.fixture.delayArtifact) {
          events['workspace.artifactProgress']({ ...input, method: 'chunks', received: 1200000, size: 3100000 });
          await new Promise(resolve => { window.fixture.finishArtifact = resolve; });
        }
        const f = window.fixture.peerFiles?.[input.artifactId] ?? window.fixture.peerFile;
        const key = window.fixture.peerFiles?.[input.artifactId] ? 'peer-' + input.artifactId : 'test-file';
        return { method: f.method || 'direct', key, name: f.name, size: atob(f.data).length, type: f.type };
      }
      if (name === 'workspace.readLinkArtifact') {
        if (input.key?.startsWith('peer-')) {
          const id = input.key.slice(5);
          if (window.fixture.peerFiles?.[id]) return window.fixture.peerFiles[id].data;
        }
        return window.fixture.peerFile.data;
      }
      if (name === 'project.artifactPreview') {
        const target = projects.find(p => p.ref.id === input.projectId)?.tasks.find(t => t.id === input.taskId);
        const artifact = target?.artifacts.find(a => a.id === input.artifactId);
        if (!artifact) throw Error('请选择本项目的本机成果');
        if (artifact.expired) throw Error('成果已过期，无法预览');
        if (window.fixture.previewErrors?.[input.artifactId]) throw Error(window.fixture.previewErrors[input.artifactId]);
        if (input.offset === undefined && window.fixture.delayPreview?.[input.artifactId]) {
          delete window.fixture.delayPreview[input.artifactId];
          await new Promise(resolve => { window.fixture.finishPreview = resolve; });
        }
        const defaultPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=';
        const file = window.fixture.previewFiles?.[input.artifactId] ?? { name: artifact.url.split('/').at(-1) || `${artifact.id}.png`, type: 'image/png', data: defaultPng };
        if (input.offset === undefined) return { name: file.name, type: file.type, size: atob(file.data).length, key: 'preview-' + artifact.id };
        return file.data;
      }
      if (name === 'project.summaryImagePreview') {
        const target = projects.find(p => p.ref.id === input.projectId)?.tasks.find(t => t.id === input.taskId);
        const item = input.kind === 'decision'
          ? target?.decisions.find(d => d.id === input.itemId)
          : target?.acceptance.find(a => a.id === input.itemId);
        if (!item?.summaryImage) throw Error('请选择本项目的本机摘要图');
        const errKey = `summary:${input.kind}:${input.itemId}`;
        if (window.fixture.previewErrors?.[errKey]) throw Error(window.fixture.previewErrors[errKey]);
        const defaultPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=';
        const file = window.fixture.previewFiles?.[errKey] ?? { name: item.summaryImage.split('/').at(-1) || `${input.itemId}.png`, type: 'image/png', data: defaultPng };
        if (input.offset === undefined) return { name: file.name, type: file.type, size: atob(file.data).length, key: 'summary-' + input.itemId };
        return file.data;
      }
      if (name === 'project.openArtifact' || name === 'project.openArtifactFolder') {
        const peer = window.fixture.links.peers.find(p => p.id === input.connectionId);
        const target = input.connectionId ? (peer?.report?.projects ?? peer?.offlineFeedback)?.find(p => p.id === input.projectId)?.feedback?.tasks.find(t => t.id === input.taskId) :
          projects.find(p => p.ref.id === input.projectId)?.tasks.find(t => t.id === input.taskId);
        const artifact = target?.artifacts.find(a => a.id === input.artifactId);
        if (!artifact) throw Error('请选择本项目的本机成果');
        if (name === 'project.openArtifact' && window.fixture.workspaceTarget.error && !/^https?:/.test(artifact.url)) throw Error('此格式无法跨工作区打开，可右键打开所在文件夹');
        if (window.fixture.artifactError) throw Error(window.fixture.artifactError);
        return { opened: true };
      }
      if (name === 'project.openMain') {
        if (window.fixture.delayOpen) await new Promise(r => { window.fixture.finishOpen = r; });
        if (window.fixture.openError) throw Error(window.fixture.openError);
        return { opened: true, multipleConversations: window.fixture.workspaceTarget.multipleConversations };
      }
      if (name === 'project.feedback') {
        const rejected = message => Object.assign(Error(message), { code: 'invalid_request' });
        if (window.fixture.delayFeedback === true || window.fixture.delayFeedback === input.projectId) { window.fixture.delayFeedback = false; await new Promise(r => { window.fixture.finishFeedback = r; }); }
        if (window.fixture.race) { window.fixture.race = false; window.fixture.prune(); throw rejected('成果已更新'); }
        if (window.fixture.failFeedback === true || window.fixture.failFeedback === input.projectId) { window.fixture.failFeedback = false; throw Error('回执连接中断'); }
        const target = projects.find(p => p.ref.id === input.projectId);
        if (!target || input.revision !== undefined && target.revision !== input.revision) throw rejected('项目已更新');
        if (window.fixture.noWrite) return clone({project:target});
        const updates = input.items.map(i => {
          const t = target.tasks.find(t => t.id === i.taskId);
          if (i.kind === 'blocked' && t.blockedRevision === i.itemRevision) return [i, t];
          const a = i.kind === 'acceptance' ? t?.acceptance.find(a => a.id === i.itemId) : t?.decisions.find(d => d.id === i.itemId);
          if (!a || i.kind === 'acceptance' && (t.phase !== 'ready' || (i.reviewTotal !== undefined && i.reviewTotal !== t.acceptance.filter(a => a.status === 'pending').length) || a.status !== 'pending' || a.revision !== i.itemRevision || a.fingerprint !== i.fingerprint)) throw rejected('stale');
          return [i, a];
        });
        for (const [i, a] of updates) {
          if (i.kind === 'blocked') { a.blockedStatus = i.result === 'discarded' ? 'discarded' : 'replied'; continue; }
          if (i.kind === 'acceptance') a.status = i.result;
          else a.answer = i.result === 'discarded' ? null : i.answer;
          a.history.push({ result:i.result ?? i.answer, revision:i.itemRevision ?? 1, note:i.note, source:'主人', at:new Date().toISOString(),
            ...(i.attachments && { attachments: i.attachments }), ...(i.presentationRevision !== undefined && { presentationRevision: i.presentationRevision }) });
        }
        target.deliveries.push({ id: 'summary', subject: '用户反馈', body: '', state: 'pending' }); target.revision++;
        target.requests.push({ id: input.requestId, fingerprint: await digest(input) });
        if (window.fixture.loseFeedbackReceipt) { window.fixture.loseFeedbackReceipt = false; throw Error('提交回执丢失'); }
        return clone({ project: target });
      }
      if (name === 'workspace.linkFeedback') {
        fixture.linkTimeoutMs = config?.timeoutMs;
        const project = links.peers.find(p => p.id === input.id).report.projects.find(p => p.id === input.projectId);
        if (options.delayLinkReply) {
          if (fixture.finishLinkReply) throw Error('正在确认上次提交，请稍候');
          await new Promise(resolve => { fixture.finishLinkReply = () => { delete fixture.finishLinkReply; resolve(); }; });
        }
        if (window.fixture.linkTimeout) return { state: 'uncertain', requestId: input.requestId, reason: '连接超时' };
        if (options.rejectLinkFeedback) return { state: 'rejected', requestId: input.requestId, reason: '项目已更新' };
        if (window.fixture.lostLinkFeedback === input.requestId) { const {id,...wire}=input; return { state: 'submitted', requestId: input.requestId, fingerprint:await digest(wire) }; }
        if (input.revision !== project.feedback.revision) return { state: 'rejected', requestId: input.requestId, reason: '项目已更新' };
        if (!options.laggingReport && !window.fixture.freezeRemoteReport) project.feedback.tasks = [];
        if (!window.fixture.freezeRemoteReport) project.feedback.revision++;
        if (options.peerProjectPage) {
          const { id, ...wire } = input;
          return { state: 'submitted', requestId: input.requestId, fingerprint: await digest(wire) };
        }
        window.fixture.lostLinkFeedback = input.requestId;
        return { state: 'uncertain', requestId: input.requestId, reason: '待核对：连接超时或断开' };
      }
      if (name === 'workspace.links') {
        if (input.operation === 'read') return clone(links);
        if (input.operation === 'retry-listen' || input.operation === 'configure') {
          if (input.operation === 'configure') {
            const { host, port, tls, publicUrl, enabled } = input;
            Object.assign(links, { host, port, tls, publicUrl, enabled, revision: links.revision + 1 });
          }
          links.error = window.fixture.retryError || '';
          links.listening = links.error ? '' : `${links.tls ? 'https' : 'http'}://${links.host}:${links.port}`;
          delete links.detectedHost;
          return clone(links);
        }
        if (input.operation === 'invite') {
          if (window.fixture.inviteError) throw Error(window.fixture.inviteError);
          Object.assign(links, { enabled: true, host: '100.64.0.42', port: 43123, publicUrl: 'http://100.64.0.42:43123', listening: 'http://100.64.0.42:43123' });
          return { ...clone(links), invitation: { code: 'AB1.fixture', expiresAt: new Date(Date.now() + 120000).toISOString() } };
        }
        if (input.operation === 'join') links.peers.push(p('joined', undefined));
        if (input.operation === 'rename') links.name = input.name.trim();
        const peer = links.peers.find(p => p.id === input.id);
        if (input.operation === 'relate') peer.relation = input.relation ?? undefined;
        if (input.operation === 'share') Object.assign(peer, input, { sharingSet: true });
        if (input.operation === 'revoke') links.peers = links.peers.filter(p => p.id !== input.id);
        links.revision++; return clone(links);
      }
      if (name === window.fixture.holdRead) await new Promise((resolve, reject) => {
        window.fixture.finishRead = ok => { delete window.fixture.holdRead; ok ? resolve() : reject(Error('read unavailable')); };
      });
      if (name === 'workspace.hermesApprovalMode') return 'smart';
      if (name === 'workspace.connections' && options.hermes && input.operation === 'read') {
        return { connection: hermes, a2a: { url: 'http://127.0.0.1:1234', port: 5678, inboundSecretSaved: !!options.connected, outboundSecretSaved: !!options.connected, revision: 1, entries: clone(window.fixture.hermesEntries ?? options.hermesEntries ?? []) } };
      }
      if (name === 'workspace.agent.targets') return { agentWorkspace: 'identity:test', availableAgents,
        ...(options.bot || options.availableBot ? { bots: [{ id: 'new-bot', name: '工作管家', agent: 'antigravity', paused: false,
          agents: options.firstSetup ? ['antigravity', 'claude', 'codex'] : ['antigravity', 'grok'] }] } : options.emptyBots ? { bots: [] } : {}),
        sessions: clone(sessions), workspaces: [{ workspace: 'identity:test', name: '示例工作区', path: '/test/工作区 with spaces' }],
        ...(window.fixture.setup ? { setup: clone(window.fixture.setup), projectUsesCodex: !!window.fixture.projectUsesCodex } : {}) };
      if (name === 'workspace.setup') return applyFixtureSetup(input.confirmation);
      if (name === 'workspace.setup.codexHome') {
        if (!input.path.startsWith('/')) throw Error('CODEX_HOME 必须是完整绝对路径');
        stored['workspace.setup.codexHome'] = input.path;
        const setup = window.fixture.setup;
        const newHooks = input.path + '/hooks.json';
        setup.paths = setup.paths.map(file => file === setup.codexHooks ? newHooks : file);
        Object.assign(setup, { codexHooks: newHooks, codexHome: input.path, confirmation: 'c'.repeat(64) });
        return { path: input.path };
      }
      if (name === 'workspace.agent.openMain') return { opened: true };
      if (name === 'workspace.agent.unbind') {
        if (input.revision !== workspace.revision) throw Error('工作间已更新');
        workspace.revision++; workspace.runId = '';
        delete workspace.session; delete workspace.bot; delete workspace.takeover;
        return clone(workspace);
      }
      if (name === 'workspace.agent.switch') {
        if (input.revision !== workspace.revision) throw Error('工作间已更新');
        if (input.mode !== 'cancel' && !workspace.runId && window.fixture.setup?.confirmation) applyFixtureSetup(input.setupConfirmation);
        workspace.revision++;
        if (options.direct && input.mode !== 'cancel') {
          workspace.runId = 'run_direct';
          workspace.session = { ...sessions[0], agent: input.agent || 'claude', title: '统筹会话' };
          if (input.mode === 'bot') workspace.bot = { id: input.botId, name: '工作管家' };
          return clone(workspace);
        }
        if (input.mode === 'bot') workspace.takeover = { id: 'selection', target: { title: '工作管家', workspace: '', agent: input.agent }, state: 'waiting', expiresAt: new Date(Date.now() + 600000).toISOString() };
        else if (input.mode === 'cancel') delete workspace.takeover;
        else workspace.takeover = { id: String(workspace.revision), target: input.mode === 'new' ? { title: '新的 ' + input.agent + ' 会话' } : sessions.find(s => s.handle === input.handle), state: 'waiting', expiresAt: new Date(Date.now() + 600000).toISOString() };
        if (input.mode === 'bot' && window.fixture.delayBot) {
          window.fixture.delayBot = false;
          workspace.takeover.state = 'sending';
          window.fixture.emit();
          await new Promise(resolve => { window.fixture.finishBot = resolve; });
          Object.assign(workspace.takeover, { state: 'waiting' });
          workspace.takeover.target.handle = 'bot-side-chat';
        }
        if (window.fixture.delaySwitch) { window.fixture.delaySwitch = false; window.fixture.emit(); await new Promise(r => { window.fixture.finishSwitch = r; }); }
        return clone(workspace);
      }
      if (name === 'workspace.connections') return [];
      throw Error('Unexpected ' + name);
    } } };
  }, { options });
  await page.goto(`http://127.0.0.1:${server.address().port}/panel`);
  await page.locator('.home-layer .home').waitFor({ state: 'attached' });
}
const rail = () => page.locator('.home-layer .inbox');
const dock = () => page.getByRole('region', { name: '待提交', exact: true });
const savedFeedback = () => page.locator('.dock [data-sheet]');
const retrySubmission = () => savedFeedback().getByRole('button', { name: '核对提交', exact: true });
const row = title => rail().getByRole('button', { name: title, exact: true });
const review = title => rail().getByRole('checkbox', { name: new RegExp('选择验收 · ' + title) });
const currentLayer = () => page.locator('.pane-layers > .layer:not([inert])');
const activeHeader = () => page.locator('.pane.wide-pane:visible .pane-top, .top');
const back = async () => {
  await activeHeader().getByRole('button', { name: /^返回「/ }).click();
};
const home = async () => {
  const jump = page.getByRole('button', { name: /^(回首页|关闭，回到组织)$/, exact: true });
  if (await jump.count()) await jump.click();
  else if (await activeHeader().getByRole('button', { name: /^返回「/ }).count()) await back();
  await page.getByRole('heading', { name: '组织', exact: true }).waitFor();
};
const project = async () => {
  await page.locator('[data-workspace=self] [data-project=p1] .pcard-h').click();
  await currentLayer().getByRole('tab', { name: '待处理', exact: true }).waitFor();
};
const openReview = async (title = '页面交付') => {
  await row(title).click();
  const area = page.locator('.wide-pane').count().then(n => n ? currentLayer() : rail());
  const body = await area;
  await body.getByRole('button', { name: '通过', exact: true }).first().waitFor();
  return body;
};
const rightClickArtifact = async entry => {
  await entry.evaluate(async el => {
    await Promise.all((el.closest('.xp')?.getAnimations() ?? []).map(animation => animation.finished));
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  await entry.click({ button: 'right' });
};
async function checkFlatSurfaces() {
  const invalid = await page.locator('.btn,.entity-chip,.artifact-btn,.pcard,.lead,.aitem,.item,.wsr,.sec-card,.card,.project-lead,.irow,.in,.layer>[data-key]:has(>.fold-h)')
    .evaluateAll(nodes => nodes.filter(node => {
      const style = getComputedStyle(node);
      return style.borderWidth !== '0px' || style.backgroundImage !== 'none';
    }).map(node => node.className));
  assert.deepEqual(invalid, []);
}
async function capture(name) {
  await checkFlatSurfaces();
  if (!process.env.PANEL_EVIDENCE_DIR) return;
  await fs.mkdir(process.env.PANEL_EVIDENCE_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(process.env.PANEL_EVIDENCE_DIR, name + '.png'), animations: 'disabled' });
}
async function leadCapture(name) {
  const directory = process.env.LEAD_EVIDENCE_DIR;
  if (!directory) return;
  await fs.mkdir(directory, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(directory, name + '.png'), animations: 'disabled' });
}
try {
  for (const theme of ['light', 'dark']) {
    for (const width of [320, 400, 1040]) await test(`长决定的底栏提示和抽屉保持单行 · ${theme} · ${width}`, async () => {
      const designQuestion = '\n### **移动端**   `首页`的[布局](https://example.com)要如何调整才能更方便地查看待处理任务？\n\n' +
        '目前首页先显示项目列表，再显示待处理任务。请考虑不同屏幕宽度下的阅读和操作体验。\n\n'.repeat(15);
      const title = '移动端 首页的布局要如何调整才能更方便地查看待处理任务？'.slice(0, 24) + '…';
      await setup({ width, inboxBatch: true, designQuestion });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
      await row('设计决定').click();
      await page.getByRole('radio', { name: '其他', exact: true }).check();
      const compact = async line => {
        const box = await line.boundingBox();
        assert.ok(box.height > 0 && box.height < 48, JSON.stringify(box));
        assert.ok(await page.locator('html, .home-layer, .dock, .sheet, .tray-list').evaluateAll(nodes =>
          nodes.every(node => node.scrollWidth <= node.clientWidth)));
      };
      const missing = dock().locator('[data-key="missing-feedback"]');
      await compact(missing);
      assert.equal(await missing.getByRole('status').textContent(), title + ' · 缺你的决定');
      const field = await missing.getByText('· 缺你的决定', { exact: true }).boundingBox();
      assert.ok(field.x >= 0 && field.x + field.width <= (await missing.getByRole('button').boundingBox()).x);
      if (width === 400) await capture('dock-missing-' + theme);
      await missing.getByRole('button', { name: '去填写' }).click();
      await page.getByRole('textbox', { name: '你的决定', exact: true }).and(page.locator(':focus')).waitFor();
      await dock().getByRole('button', { name: /已选 1 条/ }).click();
      const trayRow = dock().locator('.tray-row');
      await compact(trayRow);
      await trayRow.getByText(title + ' · 缺你的决定 · 示例项目', { exact: true }).waitFor();
    });
    await test('提交栏与底板分色、顶部投影 · ' + theme, async () => {
      await setup({ width: 400, inboxBatch: true });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
      await row('设计决定').click();
      await rail().getByRole('radio', { name: '方案一' }).check();
      await dock().getByRole('button', { name: /已选 1 条/ }).click();
      await dock().getByRole('button', { name: '提交 1 条' }).waitFor();
      const tray = page.locator('.dock>.xp.open').filter({ has: dock() });
      assert.ok(await tray.evaluate(node => {
        const style = getComputedStyle(node);
        return style.backgroundColor !== getComputedStyle(document.body).backgroundColor &&
          style.backgroundImage === 'none' && style.borderWidth === '0px' && style.boxShadow.includes('inset') && style.boxShadow.includes('-5px');
      }));
      await leadCapture('dock-submit-' + theme);
    });
    for (const width of [320, 400, 1040]) await test(`主 agent 和项目主会话 · ${theme} · ${width}`, async () => {
      const open = async options => {
        await setup({ width, direct: true, ...options });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
      };
      const main = async () => {
        await page.getByRole('button', { name: '设置', exact: true }).click();
        await page.getByRole('button', { name: '管理主 agent' }).click();
      };
      const verify = async name => {
        await checkFlatSurfaces();
        assert.ok(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth));
        if (width === 400 && name) await leadCapture(name + '-' + theme);
      };
      const button = name => currentLayer().getByRole('button', { name, exact: true });
      await open({ unbound: true, firstSetup: true, availableBot: true });
      await main();
      await button('设为主 agent').waitFor();
      assert.equal(await currentLayer().getByRole('tab').count(), 3);
      assert.equal(await button('首次配置与高级选项').getAttribute('aria-expanded'), 'false');
      assert.ok(await button('设为主 agent').evaluate(e => e.getBoundingClientRect().bottom <= innerHeight));
      await verify(theme === 'light' && 'main-unbound');
      await button('设为主 agent').click();
      await button('打开会话').waitFor();
      await verify(theme === 'light' && 'main-bound');
      await button('打开会话').click();
      await page.waitForFunction(() => fixture.calls.some(c => c.name === 'workspace.agent.openMain'));
      await button('更换').click();
      await currentLayer().getByRole('tab', { name: '已有会话' }).click();
      await currentLayer().getByText('甲会话').waitFor();
      await button('取消更换').click();
      await button('解绑').click();
      assert.equal(await currentLayer().getByRole('checkbox').count(), 0);
      await button('取消').click();
      await open({});
      await main();
      await button('解绑').click();
      const close = () => currentLayer().getByRole('checkbox', { name: '同时关闭原会话终端' });
      assert.equal(await close().isChecked(), false);
      await verify(theme === 'dark' && 'main-unbind-confirm');
      await close().check();
      await button('确认解绑').click();
      await button('创建并绑定').waitFor();
      assert.equal(await page.evaluate(() => fixture.calls.find(c => c.name === 'workspace.agent.unbind').input.closeTerminal), true);
      await open({ projectLead: true });
      await page.evaluate(() => {
        Object.assign(fixture.project.activeSession, { agent: 'antigravity', title: '示例项目主控会话' });
        fixture.project.backup = { agent: 'codex', phase: 'standby' };
      });
      await project();
      const lead = currentLayer().locator('.project-lead');
      const desc = lead.locator('.project-lead-desc');
      assert.equal(await desc.textContent(), '主用 Antigravity · 示例项目主控会话 · 在线 · 备用 Codex 待命');
      assert.deepEqual(await lead.locator('.btn.primary').allTextContents(), ['打开会话']);
      const info = await desc.boundingBox();
      const actions = await lead.locator('.project-lead-actions').boundingBox();
      assert.ok(info.y + info.height <= actions.y && info.x + info.width >= actions.x + actions.width - 1);
      const lineHeight = await desc.evaluate(e => parseFloat(getComputedStyle(e).lineHeight));
      assert.ok(info.height <= (width === 1040 ? 1 : 2) * lineHeight);
      await verify('project-lead');
      await button('解绑主会话').click();
      assert.equal(await close().isChecked(), false);
      await verify();
      await button('确认解绑').click();
      await button('新建主会话').waitFor();
      assert.deepEqual(await lead.locator('.btn.primary').allTextContents(), ['新建主会话']);
      await button('新建主会话').click();
      await button('重开主会话').waitFor();
      await button('换代理或模型').click();
      await currentLayer().getByLabel('新会话代理').selectOption('claude');
      await currentLayer().getByLabel('模型（可选）').fill('test-model');
      await button('创建并绑定').click();
      await page.waitForFunction(() => fixture.calls.some(c => c.name === 'project.lead' && c.input.model === 'test-model' && c.input.replace));
      await button('绑定已有会话').click();
      await button('换成它').first().click();
      await page.waitForFunction(() => fixture.calls.some(c => c.name === 'project.lead' && c.input.mode === 'existing'));
    });
  }
  for (const theme of ['light', 'dark']) {
    await setup({ width: 1040, visualV3: true, connected: true, hermes: true, versionLabel: '版本 v0.3.0' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
    await test('visual v3 · ' + theme + ' · two-line activity and agent cards', async () => {
      const project = page.locator('[data-project=p1]');
      await project.locator('.pcard-agent').first().waitFor();
      for (const width of [320, 400, 1040]) {
        await page.setViewportSize({ width, height: 760 });
        assert.equal(await project.evaluate(e => getComputedStyle(e.parentElement).gridTemplateColumns.split(' ').length), width === 1040 ? 2 : 1);
        const agents = await project.locator('.pcard-agent').evaluateAll(rows => rows.map(row => {
          const title = row.querySelector('.agent-title'), badge = row.querySelector('.status-chip.work');
          return title.title.length >= 60 && title.title === title.textContent && title.scrollWidth > title.clientWidth &&
            title.offsetHeight <= 24 && row.offsetHeight <= 56 && row.scrollWidth <= row.clientWidth &&
            getComputedStyle(row.querySelector('.dot.work')).backgroundColor === 'rgb(237, 178, 0)' &&
            badge.textContent === '工作中' && getComputedStyle(badge).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            getComputedStyle(badge).color !== getComputedStyle(row).color;
        }));
        assert.deepEqual(agents, [true, true]);
        assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
        assert.equal(await page.locator('[data-project=p2] .agent-title').innerText(), 'Antigravity 会话');
        assert.equal(await page.locator('[data-project=p2] .meta').innerText(), '刚刚');
        const all = page.getByRole('button', { name: '全部 agent', exact: true });
        await all.click();
        assert.equal(await page.locator('.aitem').evaluateAll(nodes => nodes.length === 3 && nodes.every(e =>
          e.scrollWidth <= e.clientWidth && e.querySelector('.agent-title').offsetHeight <= 24)), true);
        await all.click();
      }
      await page.mouse.move(0, 0);
      await capture('org-toplords-' + theme);
    });
    await test('visual v3 · ' + theme + ' · settings layers and controls', async () => {
      await page.getByRole('button', { name: '设置', exact: true }).click();
      const cards = currentLayer().locator('.sec-card');
      await cards.first().waitFor();
      assert.deepEqual(await cards.locator('.sec-h .h2').allTextContents(), ['主 agent', '外部连接', '工作间连接', '当前设备', '隐藏的项目']);
      for (const width of [1040, 320, 400]) {
        await page.setViewportSize({ width, height: 760 });
        await page.locator(width === 1040 ? '.wide-pane' : '.pane:not(.wide-pane)').waitFor();
        assert.equal(await cards.evaluateAll(nodes => nodes.every((card, i) => {
          const rect = card.getBoundingClientRect(), style = getComputedStyle(card);
          const controls = card.querySelectorAll('.lead,.entity-chip,.sec-h button,select');
          return (!i || nodes[i - 1].getBoundingClientRect().bottom <= rect.top) && style.borderTopWidth === '0px' &&
            card.scrollWidth <= card.clientWidth && [...controls].every(btn => {
              const css = getComputedStyle(btn);
              return css.borderTopWidth === '0px' && css.borderTopStyle === 'none' && css.backgroundColor !== style.backgroundColor &&
                css.backgroundColor !== 'rgba(0, 0, 0, 0)' && !btn.matches('.text');
            });
        })), true);
        assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
        if (width < 620) assert.equal(await page.locator('.pane').evaluate(pane => [...document.querySelectorAll('.home-layer .irow-h > :is(input,button)')]
          .every(control => (Number(getComputedStyle(control).zIndex) || 0) < Number(getComputedStyle(pane).zIndex))), true);
        assert.equal(await cards.locator('.sec-h .btn').count(), 2);
        assert.equal(await cards.locator('.entity-chip:has(.dot):has(.chev)').count(), 4);
      }
      await page.setViewportSize({ width: 400, height: 760 });
      await page.mouse.move(0, 0);
      await capture('settings-' + theme);
      await home();
    });
    await test('visual v3 · ' + theme + ' · left-aligned files and semantic actions', async () => {
      await page.setViewportSize({ width: 1040, height: 760 });
      await page.locator('.home.wide').waitFor();
      const body = await openReview('项目面板交付');
      const files = body.locator('.card-artifacts .artifact-btn'), actions = body.locator('.card-actions [aria-pressed]');
      assert.equal(await files.evaluateAll(nodes => nodes.length === 4 && nodes.every(e => {
        const css = getComputedStyle(e);
        return Math.abs(e.firstElementChild.getBoundingClientRect().left - e.getBoundingClientRect().left -
          parseFloat(css.paddingLeft) - parseFloat(css.borderLeftWidth)) < 1 && css.textAlign === 'left' && css.borderTopWidth === '0px' &&
          e.firstElementChild.matches('.artifact-kind') && e.lastElementChild.matches('.chev') && e.querySelector('.trunc[title]');
      })), true);
      assert.deepEqual(await actions.allTextContents(), ['通过', '需要修改', '丢弃']);
      const colors = () => actions.evaluateAll(nodes => nodes.map(e => [getComputedStyle(e).color, getComputedStyle(e).backgroundColor]));
      const original = await colors();
      for (const i of [0, 1]) assert.equal(new Set(original.map(pair => pair[i])).size, 3);
      await body.locator('.task-details').waitFor();
      await page.mouse.move(0, 0);
      const details = body.locator('.card-details');
      assert.equal(await details.evaluate(e => parseFloat(getComputedStyle(e).maxHeight) > 0 && e.clientHeight < e.firstElementChild.scrollHeight), true);
      await body.getByRole('button', { name: '展开说明', exact: true }).click();
      assert.equal(await details.evaluate(e => {
        const md = e.firstElementChild;
        return getComputedStyle(e).maxHeight === 'none' && md.scrollHeight <= e.clientHeight + 1 &&
          md.querySelector('h2').textContent === '交付核对' && md.querySelector('strong').textContent === '浅色和深色' &&
          md.querySelector('.table-wrap td').textContent === '源码' && md.querySelectorAll('th').length === 5 &&
          md.querySelectorAll('ol > li').length === 2 && md.querySelector('code').textContent === 'TopLords' &&
          md.querySelector('p > br') && md.querySelectorAll('a').length === 2 && md.scrollWidth <= md.clientWidth;
      }), true);
      await page.setViewportSize({ width: 1040, height: 780 });
      await page.mouse.move(0, 0);
      await capture('acceptance-md-' + theme);
      for (const i of [0, 1, 2]) {
        await actions.nth(i).click();
        const selected = (await colors())[i][1];
        await page.mouse.move(0, 0);
        assert.equal((await colors())[i][1], selected);
        assert.equal(await actions.nth(i).getAttribute('aria-pressed'), 'true');
        assert.notEqual((await colors())[i][1], original[i][1]);
      }
      await home();
      for (const width of [320, 400]) {
        await page.setViewportSize({ width, height: 760 });
        await page.locator('.home:not(.wide)').waitFor();
        if (width === 320) await openReview('项目面板交付');
        await rail().locator('.attention-card').waitFor();
        const expand = rail().getByRole('button', { name: '展开说明', exact: true });
        if (await expand.count()) await expand.click();
        await checkFlatSurfaces();
        assert.equal(await rail().locator('.attention-card').evaluate(card => card.scrollWidth <= card.clientWidth &&
          [...card.querySelectorAll('.artifact-btn,.card-actions,.md,.card-details')].every(e => e.scrollWidth <= e.clientWidth)), true);
      }
    });
  }
  await test('safe Markdown, stable disclosure, route and row motion, reduced motion', async () => {
    await setup({ width: 1040, visualV3: true });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      fixture.project.tasks[0].acceptance[0].details = [
        '# 标题', '正文 **加粗** 和 *斜体*', '下一行 `const value = 1`',
        '- 一', '* 二', '1. 三', '2) 四', '> 引用', '---',
        '```html', '<script>window.evil = true</script>', '```',
        '[报告](https://example.org/report) http://example.org/plain',
        '文件 | 说明 | 结果', ':--- | :---: | ---:', '[源码](src/main.ts) | **安全** | [报告](https://example.org/ok)',
        '[本机](file:///secret) [脚本](vbscript:evil)',
        '[不可执行](javascript:alert(1)) [禁用](data:text/html,unsafe)',
        '<img src=x onerror="window.evil=true">', '###### 结束'
      ].join('\n');
      window.motion = [];
      window.gridTransitions = [];
      document.addEventListener('transitionrun', e => {
        if (e.propertyName === 'grid-template-rows') gridTransitions.push(e.target.className);
      });
      document.addEventListener('animationstart', e => window.motion.push(e.animationName));
    });
    const body = await openReview('项目面板交付');
    const details = body.locator('.card-details');
    await page.waitForFunction(() => motion.includes('ab-in-up'));
    assert.equal(await details.evaluate(e => {
      const md = window.originalMarkdown = e.firstElementChild;
      return md.querySelector('h1').textContent === '标题' && md.querySelector('h6').textContent === '结束' &&
        md.querySelector('p > strong').textContent === '加粗' && md.querySelector('em').textContent === '斜体' &&
        md.querySelector('br').nextSibling.textContent.startsWith('下一行') &&
        md.querySelectorAll('ol > li,ul > li').length === 4 && !!md.querySelector('blockquote + hr') &&
        md.querySelector('pre > code').textContent === '<script>window.evil = true</script>' &&
        !md.querySelector('img,script,[onerror]') && !window.evil &&
        md.querySelector('.table-wrap td').textContent === '源码' &&
        md.querySelector('td[align=center] strong').textContent === '安全' &&
        md.querySelector('td[align=right] a').href === 'https://example.org/ok' &&
        md.querySelectorAll('a').length === 3 && [...md.querySelectorAll('a')].every(a =>
          ['http:', 'https:'].includes(a.protocol) && a.target === '_blank' && a.rel === 'noopener noreferrer') &&
        !/javascript:|data:|vbscript:|file:|\]\(|文件 \|/.test(md.textContent) && md.textContent.includes('不可执行') &&
        getComputedStyle(e).transitionProperty.includes('grid-template-rows') && e.clientHeight < md.scrollHeight;
    }), true);
    await body.getByRole('button', { name: '展开说明' }).click();
    await page.waitForFunction(() => originalMarkdown.clientHeight >= originalMarkdown.scrollHeight - 1);
    assert.ok(await page.evaluate(() => gridTransitions.includes('card-details')));
    await page.evaluate(() => { window.motion = []; fixture.emit('p1'); });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.locator('.top .spin').waitFor({ state: 'hidden' });
    assert.equal(await details.evaluate(e => e.firstElementChild === originalMarkdown &&
      !e.classList.contains('clamped') && !motion.some(name => name.startsWith('ab-in-'))), true);
    await body.getByRole('button', { name: '收起', exact: true }).click();
    await page.waitForFunction(() => parseFloat(getComputedStyle(originalMarkdown.parentElement).maxHeight) > 0);
    assert.ok(await page.evaluate(() => gridTransitions.includes('card-details clamped')));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await body.getByRole('button', { name: '展开说明' }).click();
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  });
  await test('one task row combines decisions and review, preserves other workspaces and survives partial submit', async () => {
    await setup({ width: 1040, mixedTask: true, delegatedFeedback: true });
    const entry = row('页面交付');
    assert.equal(await entry.count(), 1);
    assert.match(await entry.getAttribute('aria-description'), /待决定 · 1 项成果/);
    assert.equal(await entry.locator('.dot.need').count(), 1);
    assert.equal(await review('页面交付').count(), 0);
    await review('对方页面交付').waitFor(); // same project ID and task ID on a different peer
    const key = await entry.getAttribute('data-inbox-row');
    const body = await openReview();
    const cards = body.locator('.attention-card');
    assert.equal(await cards.count(), 2);
    await cards.nth(0).getByRole('radio', { name: '一起发布' }).check();
    await cards.nth(1).getByRole('button', { name: /核对说明/ }).waitFor();
    await cards.nth(0).getByRole('button', { name: '提交', exact: true }).click();
    await review('页面交付').waitFor();
    assert.equal(await entry.getAttribute('data-inbox-row'), key);
    assert.equal(await cards.count(), 1);
    await cards.getByRole('button', { name: '通过', exact: true }).click();
    await cards.getByRole('button', { name: '提交', exact: true }).click();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });
    await entry.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input.items.map(i => i.kind))), [['decision'], ['acceptance']]);
    await review('对方页面交付').waitFor();
  });
  await test('narrow mixed blocked task opens both actions with no quick pass', async () => {
    await setup({ width: 320, mixedTask: true });
    await page.evaluate(() => {
      Object.assign(fixture.project.tasks[0], { phase: 'blocked', blockedRevision: 1, progress: '**等待授权**' });
      fixture.project.revision++;
      fixture.emit('p1');
    });
    const entry = row('页面交付');
    await entry.filter({ hasText: '待决定 · 受阻' }).waitFor();
    assert.equal(await entry.count(), 1);
    await entry.click();
    await rail().getByRole('radio', { name: '一起发布' }).waitFor();
    await rail().locator('.attention-card .callout strong').filter({ hasText: '等待授权' }).waitFor();
    assert.equal(await rail().locator('.attention-card').count(), 2);
    assert.equal(await rail().evaluate(el => el.scrollWidth <= el.clientWidth), true);
  });
  await test('attachment size errors use the current single-file and delegated limits', async () => {
    await setup({ width: 1040, delegatedFeedback: true });
    const body = await openReview('对方页面交付');
    const card = body.locator('.attention-card').first();
    await card.getByRole('button', { name: '通过', exact: true }).click();
    const limits = await page.evaluate(() => [fixtureDraftModel.feedbackFileBytes, fixtureDraftModel.delegatedFeedbackFileBytes]);
    const formatted = bytes => bytes >= 2 ** 20 ? Math.round(bytes / 2 ** 20) + ' MiB' : Math.round(bytes / 1024) + ' KiB';
    // Exercise preflight without allocating large files. Only the 1-byte seed is uploaded.
    const drop = (name, size) => card.evaluate((node, { name, size }) => {
      const file = new File(['x'], name);
      Object.defineProperty(file, 'size', { value: size });
      node.ondrop({ preventDefault() {}, dataTransfer: { files: [file] } });
    }, { name, size });
    await drop('large.txt', limits[0] + 1);
    await page.getByRole('alert').filter({ hasText: '「large.txt」超过 ' + formatted(limits[0]) }).waitFor();
    await drop('seed.txt', 1);
    await card.getByText('seed.txt', { exact: true }).waitFor();
    await drop('more.txt', limits[1]);
    await page.getByRole('alert').filter({ hasText: '跨工作间附件总计最多 ' + formatted(limits[1]) }).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'panel.feedbackFile').map(c => c.input.file.name)), ['seed.txt']);
    await card.getByRole('button', { name: '提交', exact: true }).click();
    await page.waitForFunction(() => fixture.linkTimeoutMs === 150_000);
  });
  await test('wide split follows the pointer, clamps, persists, aligns with detail and hides below 620', async () => {
    await setup({ width: 1040 });
    const handle = () => page.getByRole('separator', { name: '调整待处理栏宽度' });
    const width = async () => Math.round((await rail().boundingBox()).width);
    const drag = async distance => {
      const box = await handle().boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + distance, y, { steps: 6 });
      await page.mouse.up();
    };
    await handle().waitFor();
    const initial = await width();
    await drag(78);
    const savedWidth = await width();
    assert.equal(savedWidth, initial + 78);
    await page.waitForFunction(w => fixture.stored['panel.home']?.railWidth === w, savedWidth);
    await setup({ width: 1040, stored: await page.evaluate(() => fixture.stored) });
    await handle().waitFor();
    assert.equal(await width(), savedWidth);
    const right = (await page.locator('.organization').boundingBox()).x;
    await openReview();
    assert.equal((await page.locator('.wide-pane').boundingBox()).x, right);
    await handle().press('ArrowLeft');
    await handle().press('ArrowLeft');
    assert.equal(await width(), savedWidth - 20);
    assert.equal((await page.locator('.wide-pane').boundingBox()).x, right - 20);
    await drag(360);
    assert.equal(await width(), 572);
    await page.setViewportSize({ width: 620, height: 900 });
    await page.waitForFunction(() => document.querySelector('.rail-separator')?.getAttribute('aria-valuenow') === '240');
    assert.equal(await width(), 240);
    await page.setViewportSize({ width: 619, height: 900 });
    await page.locator('.rail-separator').waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1040, height: 900 });
    await handle().waitFor();
    await drag(-420);
    assert.equal(await width(), 240);
    await handle().dblclick();
    assert.equal(await width(), initial);
  });
  await test('one card submits only itself and leaves checked items for a separate batch', async () => {
    await setup({ width: 1040, inboxBatch: true });
    await review('页面交付').check();
    const body = await openReview();
    const first = body.locator('.card').filter({ hasText: '成果 a1' });
    await first.getByRole('button', { name: '需要修改' }).click();
    const submit = first.getByRole('button', { name: '提交', exact: true });
    assert.equal(await submit.count(), 0);
    await first.getByRole('textbox', { name: '修改意见' }).fill('补一张说明图');
    const chooser = page.waitForEvent('filechooser');
    await first.getByRole('button', { name: '添加附件' }).click();
    await (await chooser).setFiles({ name: '补充.txt', mimeType: 'text/plain', buffer: Buffer.from('反馈') });
    await first.getByText('补充.txt', { exact: true }).waitFor();
    await submit.click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    const writes = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input.items.map(i => i.itemId)));
    assert.deepEqual(await writes(), [['a1']]);
    await review('移动端交付').check();
    await dock().getByRole('button', { name: '提交 2 条' }).click();
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    assert.deepEqual((await writes()).flat().sort(), ['a1', 'a2', 'b1']);
  });
  await test('pending workspace opens verification and new connections omit saved-token help', async () => {
    await setup();
    await page.locator('.note').filter({ hasText: '有工作间连接待核对' }).click();
    await currentLayer().getByRole('button', { name: '核对连接', exact: true }).waitFor();
    await back();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await currentLayer().getByRole('button', { name: '添加连接' }).click();
    await currentLayer().getByLabel('对方的令牌').waitFor();
    assert.doesNotMatch(await currentLayer().innerText(), /留空保留/);
  });
  await setup({ inboxBatch: true, width: 1040 });
  await test('stale and superseded feedback drafts auto-clean without an active attempt while other acceptances submit', async () => {
    const body = await openReview();
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    const field = body.getByRole('textbox', { name: '修改意见' });
    await field.fill('旧版测试草稿');
    await field.evaluate(textarea => {
      const data = new DataTransfer();
      data.items.add(new File(['旧版测试附件'], '旧版.txt', { type: 'text/plain' }));
      textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    });
    const readDraft = () => page.evaluate(() => Object.values(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).find(d => d.itemId === 'a1'));
    await page.waitForFunction(() => Object.values(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).some(d => d.attachments?.length));
    await page.evaluate(() => {
      fixture.project.tasks[0].acceptance[0].status = 'changes_requested';
      fixture.project.revision++;
      fixture.emit();
    });
    await currentLayer().getByRole('heading', { name: '成果 a1', exact: true }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => Object.keys(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).length === 0);
    assert.equal(await savedFeedback().getByRole('button', { name: /保留草稿/ }).count(), 0);
    assert.equal(await page.getByText(/已失效|第 1 版/).count(), 0);
    await review('动效交付').check();
    const submit = dock().getByRole('button', { name: /^提交 \d+ 条$/ });
    const label = await submit.innerText();
    await submit.click();
    await page.locator('.dock .toast').waitFor();
    const sent = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input.items.map(i => i.itemId)));
    assert.deepEqual({ label, sent }, { label: '提交 1 条', sent: [['a3']] });
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    assert.equal(await readDraft(), undefined);
  });
  await setup({ inboxBatch: true, width: 1040 });
  await test('local feedback coalesces concurrent project changes after its receipt and cleans stale peer drafts', async () => {
    const startSubmit = async (title, count) => {
      await review(title).check();
      await page.evaluate(() => { fixture.delayFeedback = 'p1'; fixture.finishFeedback = undefined; fixture.calls.length = 0; });
      await dock().getByRole('button', { name: `提交 ${count} 条`, exact: true }).click();
      await page.waitForFunction(() => !!fixture.finishFeedback);
    };
    const reads = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.overview').length);
    await startSubmit('动效交付', 1);
    await page.evaluate(() => { fixture.emit('p1'); fixture.finishFeedback(); });
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    assert.equal(await reads(), 0);

    const mobile = await openReview('移动端交付');
    await startSubmit('页面交付', 2);
    await page.evaluate(() => {
      const b = fixture.projects[1], task = b.tasks[0], item = task.acceptance[0];
      const key = JSON.stringify([task.id, 'acceptance', item.id]);
      const draft = { taskId: task.id, kind: 'acceptance', itemId: item.id, itemRevision: item.revision,
        title: item.title, signature: item.fingerprint, fingerprint: item.fingerprint, result: 'changes_requested', note: '保留上一版意见' };
      // A second panel saves its choice while this panel is submitting A.
      fixture.stored['panel.feedbackState'].p2 = { entries: { [key]: draft }, versions: { [key]: 1 }, floor: 0 };
      fixture.emit('p1');
      b.revision++; item.revision++; item.fingerprint = 'version-2-b1'; item.title = '新版移动端成果';
      fixture.emit('p2'); fixture.emit('p2');
      fixture.finishFeedback();
    });
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    await mobile.getByRole('heading', { name: '新版移动端成果', exact: true }).waitFor({ timeout: 3000 });
    await page.waitForFunction(() => Object.keys(fixture.stored['panel.feedbackState'].p2?.entries ?? {}).length === 0);
    assert.equal(await savedFeedback().getByRole('button', { name: /保留草稿/ }).count(), 0);
    assert.equal(await reads(), 1);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input.projectId)), ['p1']);
  });
  const oldKey = JSON.stringify(['retired', 'acceptance', 'old']);
  const oldDraft = { taskId: 'retired', kind: 'acceptance', itemId: 'old', itemRevision: 1, title: '旧验收',
    signature: 'old-v1', fingerprint: 'old-v1', result: 'changes_requested', note: '隔离测试草稿',
    attachments: [{ id: '42d954c8-e51c-4da3-be73-5d6d883230f5', name: '旧草稿附件.txt', size: 3, sha256: 'a'.repeat(64) }] };
  const oldSheet = () => ({ entries: { [oldKey]: oldDraft }, versions: { [oldKey]: 1 }, floor: 0 });
  const oldFiles = { [oldDraft.attachments[0].id]: { 0: 'b2xk' } };
  const rejected = { signature: 'old', keys: [oldKey], input: { projectId: 'p1', requestId: 'old-rejected', revision: 1, items: [oldDraft] }, rejected: true, reason: '项目已更新' };
  await setup({ inboxBatch: true, width: 1040 });
  await test('background refresh skips unrelated details and agent activity skips the overview and project reads', async () => {
    const detail = await openReview('页面交付');
    await page.evaluate(() => {
      fixture.calls.length = 0;
      const mobile = fixture.projects[1];
      mobile.revision++;
      mobile.tasks[0].title = '新标题仅用于隔离刷新验证';
      fixture.emit('p2'); fixture.emit('p2');
    });
    await page.getByText('新标题仅用于隔离刷新验证', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.map(c => c.name)), ['workspace.overview']);
    assert.equal(await detail.getByRole('heading', { name: '成果 a1', exact: true }).count(), 1);
    await page.evaluate(() => { fixture.calls.length = 0; fixture.live.ok = false; fixture.emitAgents(); });
    await page.waitForFunction(() => fixture.calls.some(c => c.name === 'workspace.agents'));
    assert.deepEqual(await page.evaluate(() => fixture.calls.map(c => c.name)), ['workspace.agents']);

    await home();
    await project();
    await page.evaluate(() => { fixture.calls.length = 0; fixture.live.ok = true; fixture.emitAgents(); });
    await page.waitForFunction(() => fixture.calls.some(c => c.name === 'workspace.agents'));
    await page.waitForTimeout(50);
    assert.deepEqual(await page.evaluate(() => fixture.calls.map(c => c.name)), ['workspace.agents']);

    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '分工', exact: true }).waitFor();
    await page.evaluate(() => { fixture.calls.length = 0; fixture.emitAgents(); fixture.emitAgents(); fixture.emitAgents(); });
    await page.waitForFunction(() => fixture.calls.some(c => c.name === 'project.lead'));
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.lead').length), 1);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.overview').length), 0);
  });
  await setup({ width: 1040, inboxBatch: true });
  await test('debounced note edits survive removing an attachment or re-clicking the active result button', async () => {
    const body = await openReview();
    const card = body.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a1', exact: true }) });
    await card.getByRole('button', { name: '需要修改', exact: true }).click();
    const field = card.getByRole('textbox', { name: '修改意见' });
    const attach = async name => {
      await field.evaluate((textarea, fileName) => {
        const data = new DataTransfer();
        data.items.add(new File(['附件内容'], fileName, { type: 'text/plain' }));
        textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      }, name);
      await card.getByRole('button', { name: '移除 ' + name, exact: true }).waitFor();
    };
    await attach('样例.txt');
    await field.fill('第一段');
    await page.waitForTimeout(320);
    await field.fill('第一段加上第二段');
    await card.getByRole('button', { name: '移除 样例.txt', exact: true }).click();
    await card.getByRole('button', { name: '移除 样例.txt', exact: true }).waitFor({ state: 'detached' });
    assert.equal(await card.getByRole('textbox', { name: '修改意见' }).inputValue(), '第一段加上第二段');
    await page.waitForFunction(() => {
      const draft = Object.values(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).find(d => d.itemId === 'a1');
      return draft?.note === '第一段加上第二段' && !draft.attachments?.length;
    });
    await attach('二号.txt');
    await card.getByRole('textbox', { name: '修改意见' }).fill('第三段修改意见');
    await card.getByRole('button', { name: '需要修改', exact: true }).click();
    assert.equal(await card.getByRole('textbox', { name: '修改意见' }).inputValue(), '第三段修改意见');
    await card.getByRole('button', { name: '移除 二号.txt', exact: true }).waitFor();
    await page.waitForFunction(() => {
      const draft = Object.values(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).find(d => d.itemId === 'a1');
      return draft?.note === '第三段修改意见' && draft.attachments?.some(f => f.name === '二号.txt');
    });
  });
  await setup({ width: 1040, projectBackupRecovery: true });
  await test('workspace.agentsChanged refreshes project lead online state and project-settings sessions with coalescing', async () => {
    await page.evaluate(() => { fixture.project.activeSession.online = 'unknown'; fixture.live.ok = false; });
    await project();
    await page.evaluate(() => {
      fixture.calls.length = 0;
      fixture.project.activeSession.online = 'online';
      fixture.live.ok = true;
      fixture.emitAgents(); fixture.emitAgents(); fixture.emitAgents();
    });
    await currentLayer().getByText(/当前设计会话 · 在线/).waitFor();
    assert.equal(await currentLayer().getByText(/agent 状态暂时读不到/).count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.read').length), 1);

    await page.evaluate(() => {
      fixture.calls.length = 0;
      fixture.project.activeSession.online = 'offline';
      fixture.emitAgents(); fixture.emitAgents(); fixture.emitAgents();
    });
    await currentLayer().getByText(/当前设计会话 · 离线/).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.read').length), 1);

    await page.evaluate(() => { fixture.project.activeSession.online = 'online'; });
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '在线会话', exact: true }).waitFor();
    assert.equal(await currentLayer().getByRole('button', { name: '将当前代管备用转正为主会话', exact: true }).count(), 0);
    await page.evaluate(() => {
      fixture.calls.length = 0;
      fixture.project.activeSession.online = 'offline';
      fixture.projectSessions.push({ handle: 'project-session-new', title: '新增在线会话', workspace: 'identity:test', workspaceName: '示例工作区', path: '/test', agent: 'codex', online: 'online' });
      fixture.emitAgents(); fixture.emitAgents(); fixture.emitAgents();
    });
    await currentLayer().getByText('新增在线会话', { exact: true }).waitFor();
    await currentLayer().getByRole('button', { name: '将当前代管备用转正为主会话', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.lead').length), 1);
  });
  await setup({ width: 1040, inboxBatch: true, feedbackFiles: oldFiles,
    stored: { 'panel.feedbackState': { p1: { ...oldSheet(), attempt: rejected } } } });
  await test('closing a rejected failure toast clears the attempt and auto-cleans stale drafts, and dismissed rejected residue cleans on refresh', async () => {
    await page.getByRole('alert').filter({ hasText: '项目已更新' }).waitFor();
    assert.equal(await page.evaluate(() => Object.keys(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).length), 1);
    await page.getByRole('button', { name: '关闭提示', exact: true }).click();
    await page.waitForFunction(() => !fixture.stored['panel.feedbackState'].p1?.attempt && Object.keys(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).length === 0);
    await page.evaluate(({ sheet, attempt }) => {
      const dismissed = JSON.stringify([attempt.input.requestId, true, attempt.reason]);
      fixture.stored['panel.feedbackState'].p1 = { ...sheet, attempt, dismissed };
    }, { sheet: oldSheet(), attempt: rejected });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => !fixture.stored['panel.feedbackState'].p1?.attempt && Object.keys(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).length === 0);
  });
  await setup({ width: 1040, inboxBatch: true });
  await test('panel.draftsChanged intercepted during debounced editing re-renders after flush completes', async () => {
    const body = await openReview();
    const card = body.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a1', exact: true }) });
    await card.getByRole('button', { name: '需要修改', exact: true }).click();
    const field = card.getByRole('textbox', { name: '修改意见' });
    await field.fill('先');
    await field.fill('先输入一段');
    await page.evaluate(() => {
      const b = fixture.projects[1], task = b.tasks[0], item = task.acceptance[0];
      const key = JSON.stringify([task.id, 'acceptance', item.id]);
      fixture.stored['panel.feedbackState'].p2 = {
        entries: { [key]: { taskId: task.id, kind: 'acceptance', itemId: item.id, itemRevision: item.revision,
          title: item.title, signature: item.fingerprint, fingerprint: item.fingerprint, result: 'passed' } },
        versions: { [key]: 1 }, floor: 0
      };
      fixture.emitDrafts();
    });
    await dock().getByRole('button', { name: '提交 2 条', exact: true }).waitFor();
    await dock().getByRole('button', { name: /已选 2 条 · 2 个项目/ }).waitFor();
  });
  await setup({ width: 1040, inboxBatch: true, feedbackFiles: oldFiles,
    stored: { 'panel.feedbackState': { p1: { ...oldSheet(), attempt: rejected } } } });
  await test('a rejected stale batch does not block explicit selections and stale drafts clean up once the attempt clears', async () => {
    await review('页面交付').check();
    await review('移动端交付').check();
    await dock().getByRole('button', { name: '提交 3 条' }).click();
    await page.getByRole('status').filter({ hasText: '已提交 3 条' }).waitFor();
    const sent = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input));
    assert.deepEqual(sent.map(r => [r.projectId, r.items.map(i => i.itemId)]).sort(), [['p1', ['a1', 'a2']], ['p2', ['b1']]]);
    assert.ok(sent.every(r => r.requestId !== rejected.input.requestId));
    await page.waitForFunction(() => Object.keys(fixture.stored['panel.feedbackState'].p1?.entries ?? {}).length === 0);
  });
  const peerId = JSON.stringify(['up', 'p1']);
  await setup({ width: 360, delegatedFeedback: true, feedbackFiles: oldFiles, stored: { 'panel.feedbackState': { [peerId]: oldSheet() } } });
  await test('unavailable peer drafts stay until synced, stale drafts auto-clean without an attempt, and in-flight attempts wait for proof', async () => {
    const sheet = () => page.evaluate(peerId => fixture.stored['panel.feedbackState'][peerId], peerId);
    const writes = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.linkFeedback').map(c => c.input));
    const state = await page.evaluate(() => {
      const peer = fixture.links.peers[0];
      fixture.originalReport = peer.report;
      peer.report = { ...peer.report, feedbackTruncated: true, projects: peer.report.projects.map(({ feedback, ...project }) => project) };
      fixture.emit();
      return peer.report.projects[0].name;
    });
    // Re-seed oldSheet while report is truncated to verify unavailable drafts are retained as 待同步.
    await page.evaluate(([peerId, s]) => {
      Object.values(s.entries)[0].title = '> 1. __旧验收__\n\n' + '详细说明'.repeat(150);
      fixture.stored['panel.feedbackState'][peerId] = s;
    }, [peerId, oldSheet()]);
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.top button.spin'));
    await savedFeedback().getByRole('button', { name: '1 条保留草稿' }).click();
    await savedFeedback().getByText(new RegExp('待同步 · 旧验收 · ' + state)).waitFor();
    assert.ok((await savedFeedback().locator('summary').boundingBox()).height < 32);
    assert.equal(await savedFeedback().getByText(/第 1 版/).count(), 0);
    assert.equal(await dock().count(), 0);
    await page.evaluate(() => {
      fixture.links.peers[0].report = fixture.originalReport;
      fixture.linkTimeout = true;
      fixture.emit();
    });
    await page.waitForFunction(peerId => Object.keys(fixture.stored['panel.feedbackState'][peerId]?.entries ?? {}).length === 0, peerId);
    await review('对方页面交付').check();
    await dock().getByRole('button', { name: '提交 1 条' }).click();
    await page.waitForFunction(peerId => fixture.stored['panel.feedbackState'][peerId]?.attempt?.autoChecked, peerId);
    const original = await sheet();
    const originalRequest = { id: 'up', ...original.attempt.input };
    assert.deepEqual(await writes(), [originalRequest, originalRequest]);
    await page.evaluate(() => {
      const feedback = fixture.links.peers[0].report.projects[0].feedback;
      feedback.tasks = [];
      feedback.revision++;
      fixture.emit();
    });
    await row('对方设计决定').waitFor({ state: 'hidden' });
    await retrySubmission().click();
    await page.waitForFunction(peerId => fixture.stored['panel.feedbackState'][peerId]?.attempt?.reason === '连接超时' &&
      fixture.calls.filter(c => c.name === 'workspace.linkFeedback').length === 3, peerId);
    assert.deepEqual(await writes(), Array(3).fill(originalRequest));
    assert.deepEqual((await sheet()).entries, original.entries);
    assert.equal((await sheet()).attempt.signature, original.attempt.signature);
    await page.evaluate(id => { fixture.linkTimeout = false; fixture.lostLinkFeedback = id; }, original.attempt.input.requestId);
    await retrySubmission().click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    assert.deepEqual(await writes(), Array(4).fill(originalRequest));
    assert.equal((await sheet()).attempt, undefined);
    assert.deepEqual((await sheet()).entries, {});
  });
  await setup({ inboxBatch: true, width: 1040 });
  await test('feedback text input debounces IPC while typing, flushes on blur and immediately before submit', async () => {
    const body = await openReview();
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    await page.waitForFunction(() => Object.keys(fixture.stored['panel.feedbackState']?.p1?.entries ?? {}).length === 1);
    const field = body.getByRole('textbox', { name: '修改意见' });
    const submit = dock().getByRole('button', { name: '提交 1 条', exact: true });
    assert.equal(await submit.isDisabled(), true);
    await page.evaluate(() => { fixture.calls.length = 0; });
    await field.focus();
    for (const text of ['修', '修改', '修改标', '修改标题', '修改标题与', '修改标题与间距']) {
      await field.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, text);
    }
    // Submit button enables immediately without firing an IPC per keystroke.
    assert.equal(await submit.isEnabled(), true);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'panel.feedbackState').length), 0);
    // After the debounce window, exactly one IPC persists the latest draft text.
    await page.waitForFunction(() => fixture.calls.filter(c => c.name === 'panel.feedbackState').length === 1);
    assert.equal(await page.evaluate(() => Object.values(fixture.stored['panel.feedbackState'].p1.entries)[0].note), '修改标题与间距');

    // Blur flushes immediately without waiting for the debounce timer.
    await page.evaluate(() => { fixture.calls.length = 0; });
    await field.evaluate(el => { el.value = '失焦立即落盘'; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); });
    await page.waitForFunction(() => Object.values(fixture.stored['panel.feedbackState'].p1.entries)[0].note === '失焦立即落盘');
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'panel.feedbackState').length), 1);

    // Clicking submit immediately after typing flushes the latest text before project.feedback.
    await field.focus();
    await field.evaluate(el => { el.value = '提交前强制落盘'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await submit.click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    const submitted = await page.evaluate(() => fixture.calls.find(c => c.name === 'project.feedback').input.items[0]);
    assert.equal(submitted.note, '提交前强制落盘');
  });
  await setup({ hermes: true, connected: true, width: 400, hermesEntries: [
    ...Array.from({ length: 98 }, (_, i) => ({ id: 'done-' + i, direction: 'outgoing', notification: 'sent',
      task: { id: 'done-' + i, status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date(Date.now() - (100 - i) * 60_000).toISOString() } } })),
    { id: 'working-1', direction: 'outgoing', notification: 'none',
      task: { id: 'working-1', status: { state: 'TASK_STATE_WORKING', timestamp: new Date(Date.now() - 30_000).toISOString() } } },
    { id: 'failed-1', direction: 'incoming', notification: 'uncertain', error: '发送结果待核对',
      task: { id: 'failed-1', status: { state: 'TASK_STATE_FAILED', timestamp: new Date(Date.now() - 10_000).toISOString() } } }
  ] });
  await test('A2A connection page renders only active/error items or one latest summary instead of 100 history cards', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await currentLayer().getByRole('button', { name: 'Hermes', exact: true }).click();
    const activeSection = currentLayer().getByRole('region', { name: '当前往来', exact: true });
    await activeSection.waitFor();
    assert.equal(await currentLayer().getByRole('region', { name: '最近往来', exact: true }).count(), 0);
    assert.equal(await activeSection.locator('.card').count(), 2);
    assert.equal(await currentLayer().locator('input,select,textarea').count(), 0);
    await currentLayer().getByRole('button', { name: '检查连接' }).waitFor();
    await currentLayer().getByRole('button', { name: '编辑配置' }).click();
    await currentLayer().getByLabel('对方的令牌').waitFor();
    await currentLayer().getByText('令牌已保存时，留空保留。').waitFor();
    await currentLayer().getByRole('button', { name: '取消编辑' }).click();
    assert.equal(await currentLayer().locator('input,select,textarea').count(), 0);
    await activeSection.getByText(/发出 · 处理中/).waitFor();
    await activeSection.getByText(/收到 · 失败/).waitFor();
    await activeSection.getByText('发送结果待核对', { exact: true }).waitFor();
    assert.equal(await activeSection.getByText(/TASK_STATE_/).count(), 0);

    await page.evaluate(() => {
      fixture.hermesEntries = Array.from({ length: 100 }, (_, i) => ({
        id: 'done-' + i, direction: i === 99 ? 'incoming' : 'outgoing', notification: 'sent',
        task: { id: 'done-' + i, status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date(Date.now() - (100 - i) * 1000).toISOString() } }
      }));
    });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    const latestSection = currentLayer().getByRole('region', { name: '最近往来', exact: true });
    await latestSection.waitFor();
    assert.equal(await currentLayer().getByRole('region', { name: '当前往来', exact: true }).count(), 0);
    assert.equal(await latestSection.locator('.card').count(), 0);
    await latestSection.getByText(/收到 · 已完成/).waitFor();
  });
  await setup({ width: 1040, inboxBatch: true });
  await test('dock locates the missing acceptance field within a task and across projects', async () => {
    const card = title => currentLayer().locator('.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const needsChanges = title => card(title).getByRole('button', { name: '需要修改', exact: true }).click();
    const note = title => card(title).getByRole('textbox', { name: '修改意见' });
    const fillMissing = () => dock().getByRole('button', { name: '去填写', exact: true }).click();
    const focusMissing = () => note('成果 a2').and(page.locator(':focus')).waitFor();
    await openReview();
    await needsChanges('成果 a2');
    await note('成果 a2').fill(' \n ');
    const payload = '第二项验收附件';
    await note('成果 a2').evaluate((editor, payload) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([payload], '验收说明.txt', { type: 'text/plain' }));
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, payload);
    await card('成果 a2').getByText('验收说明.txt', { exact: true }).waitFor();
    await needsChanges('成果 a1');
    await note('成果 a1').fill('第一项的修改意见');
    await dock().getByRole('status').getByText('成果 a2 · 缺修改意见', { exact: true }).waitFor();
    const submit = dock().getByRole('button', { name: /^提交 \d+ 条$/ });
    assert.equal(await submit.isDisabled(), true);
    await submit.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'project.feedback')), false);
    await fillMissing();
    await focusMissing();

    await openReview('移动端交付');
    await card('成果 b1').getByRole('button', { name: '通过', exact: true }).click();
    assert.equal(await card('成果 b1').getByRole('textbox', { name: '通过留言（选填）' }).inputValue(), '');
    await fillMissing();
    await focusMissing();
    await note('成果 a2').fill('第二项的修改意见');
    await card('成果 a2').getByText('验收说明.txt', { exact: true }).waitFor();
    assert.equal(await submit.isEnabled(), true);
    await submit.click();
    await page.getByRole('status').getByText('已提交 3 条', { exact: true }).waitFor();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });
    const { calls, files } = await page.evaluate(() => ({
      calls: fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input),
      files: fixture.feedbackFiles,
    }));
    const selected = calls.flatMap(c => c.items.map(i => [c.projectId, i.itemId, i.result, i.note ?? ''])).sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepEqual(selected, [
      ['p1', 'a1', 'changes_requested', '第一项的修改意见'],
      ['p1', 'a2', 'changes_requested', '第二项的修改意见'],
      ['p2', 'b1', 'passed', ''],
    ]);
    const attachment = calls.find(c => c.projectId === 'p1').items.find(i => i.itemId === 'a2').attachments[0];
    assert.equal(attachment.name, '验收说明.txt');
    assert.equal(files[attachment.id][0], Buffer.from(payload).toString('base64'));
  });
  await setup({ width: 360, inboxBatch: true, blocked: true });
  await test('narrow dock lists missing fields and reopens the existing inbox editors', async () => {
    const fillMissing = () => dock().getByRole('button', { name: '去填写', exact: true }).click();
    await rail().getByRole('button', { name: /^再看 / }).click();
    await row('设计决定').click();
    await rail().getByRole('radio', { name: '其他', exact: true }).check();
    const answer = rail().getByRole('textbox', { name: '你的决定', exact: true });
    await answer.fill(' \n ');
    await row('等待补建').click();
    await rail().getByRole('textbox', { name: '受阻备注', exact: true }).fill('   ');
    await dock().getByRole('button', { name: '已选 2 条 · 1 个项目', exact: true }).click();
    await dock().getByText('选择方案 · 缺你的决定 · 示例项目', { exact: true }).waitFor();
    await dock().getByText('等待补建 · 缺受阻备注 · 示例项目', { exact: true }).waitFor();
    await row('设计决定').click();
    assert.equal(await rail().locator('.fold-h').count(), 0);
    await fillMissing();
    await answer.and(page.locator(':focus')).waitFor();
    assert.equal(await page.locator('.pane').count(), 0);
    await rail().getByRole('radio', { name: '方案一', exact: true }).check();
    assert.equal(await rail().getByRole('textbox', { name: '补充说明（选填）', exact: true }).inputValue(), '');
    await dock().getByRole('status').getByText('等待补建 · 缺受阻备注', { exact: true }).waitFor();

    await project();
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await fillMissing();
    assert.equal(await currentLayer().getByRole('tab', { name: '待处理', exact: true }).getAttribute('aria-selected'), 'true');
    const blocked = currentLayer().getByRole('textbox', { name: '受阻备注', exact: true });
    await blocked.and(page.locator(':focus')).waitFor();
    await blocked.fill('补建完成');
    await dock().getByRole('button', { name: '提交 2 条', exact: true }).click();
    await page.getByRole('status').getByText('已提交 2 条', { exact: true }).waitFor();
    const items = await page.evaluate(() => fixture.calls.find(c => c.name === 'project.feedback').input.items);
    assert.deepEqual(items.map(i => [i.kind, i.answer ?? '', i.note ?? '']), [
      ['decision', '方案一', ''], ['blocked', '', '补建完成'],
    ]);
  });
  await setup({ width: 360, feedbackDecisions: true });
  await test('decision and acceptance share drop and paste, retain one draft each, and reopen scoped history', async () => {
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a82kAAAAASUVORK5CYII=';
    const payload = Buffer.from('文本附件内容').toString('base64');
    const note = '请对照截图和修改记录';
    const transfer = (field, type, name, data, mimeType = 'text/plain') => field.evaluate((textarea, { type, name, data, mimeType }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name, { type: mimeType }));
      const options = { bubbles: true, cancelable: true };
      textarea.dispatchEvent(type === 'paste' ? new ClipboardEvent('paste', { ...options, clipboardData: dt }) : new DragEvent('drop', { ...options, dataTransfer: dt }));
    }, { type, name, data, mimeType });
    const body = await openReview();
    const reviewCard = body.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a1', exact: true }) });
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    const field = body.getByRole('textbox', { name: '修改意见' });
    await field.fill(note);
    await transfer(field, 'paste', '验收截图.png', image, 'image/png');
    await reviewCard.getByText('验收截图.png', { exact: true }).waitFor();
    await reviewCard.getByRole('button', { name: '通过', exact: true }).click();
    const passNote = reviewCard.getByRole('textbox', { name: '通过留言（选填）' });
    await transfer(passNote, 'drop', '验收记录.txt', payload);
    await reviewCard.getByText('验收记录.txt', { exact: true }).waitFor();
    await reviewCard.getByRole('button', { name: '需要修改', exact: true }).click();
    await field.fill(note);

    await row('设计决定').click();
    const decision = () => rail().locator('.card').filter({ has: page.getByRole('heading', { name: '采用哪个方案？' }) });
    await decision().getByRole('radio', { name: '方案甲' }).check();
    const supplement = decision().getByRole('textbox', { name: '补充说明（选填）' });
    assert.ok(await supplement.evaluate(textarea => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', '这段文字正常粘贴');
      return textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }));
    await supplement.fill('这段文字正常粘贴');
    await transfer(supplement, 'paste', '决定截图.png', image, 'image/png');
    await decision().getByText('决定截图.png', { exact: true }).waitFor();
    await decision().getByRole('radio', { name: '其他' }).check();
    const custom = decision().getByRole('textbox', { name: '你的决定' });
    await custom.fill('采用组合方案');
    await transfer(custom, 'drop', '决定记录.txt', payload);
    await decision().getByText('决定记录.txt', { exact: true }).waitFor();
    await transfer(custom, 'paste', '决定截图.png', image, 'image/png');
    await dock().locator('button:enabled').filter({ hasText: '提交 2 条' }).waitFor();
    await transfer(supplement, 'drop', '待移除.txt', payload);
    await decision().getByText('待移除.txt', { exact: true }).waitFor();
    assert.equal(await decision().getByText('决定截图.png', { exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'panel.feedbackFile' && c.input.file.name === '决定截图.png').length), 1);
    assert.equal(await page.getByRole('button', { name: '添加附件' }).count(), 2);
    assert.equal(await page.locator('input[type=file]').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.waitForFunction(() => Object.values(fixture.stored['panel.feedbackState'].p1.entries).find(row => row.kind === 'decision').attachments.length === 3);
    const draft = await page.evaluate(() => ({ stored: fixture.stored, feedbackFiles: fixture.feedbackFiles }));
    await setup({ ...draft, width: 360, feedbackDecisions: true });
    await decision().getByText('决定记录.txt', { exact: true }).waitFor();
    assert.equal(await decision().getByRole('textbox', { name: '你的决定' }).inputValue(), '采用组合方案');
    assert.equal(await decision().getByRole('textbox', { name: '补充说明（选填）' }).inputValue(), '这段文字正常粘贴');
    const remove = decision().getByRole('button', { name: '移除 待移除.txt' });
    await remove.focus();
    await remove.press('Enter');
    assert.equal(await decision().getByText('待移除.txt', { exact: true }).count(), 0);
    assert.equal(await rail().getByRole('textbox', { name: '修改意见' }).inputValue(), note);

    await dock().getByRole('button', { name: '提交 2 条', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    const { submission, persisted } = await page.evaluate(() => ({ submission: fixture.calls.find(c => c.name === 'project.feedback').input,
      persisted: { feedbackProject: fixture.project, feedbackFiles: fixture.feedbackFiles } }));
    const item = submission.items.find(i => i.kind === 'acceptance');
    assert.deepEqual([submission.projectId, item.taskId, item.itemId, item.itemRevision, item.note], ['p1', 't1', 'a1', 1, note]);
    assert.deepEqual(item.attachments.map(f => f.name), ['验收截图.png', '验收记录.txt']);
    assert.deepEqual(persisted.feedbackProject.tasks[0].acceptance[0].history[0].attachments, item.attachments);
    const reply = submission.items.find(i => i.kind === 'decision');
    assert.deepEqual([reply.taskId, reply.itemId, reply.itemRevision, reply.presentationRevision, reply.answer, reply.note],
      ['d1', 'direction', 1, 2, '采用组合方案', '这段文字正常粘贴']);
    assert.deepEqual(reply.attachments.map(f => f.name), ['决定截图.png', '决定记录.txt']);
    for (const i of [item, reply]) assert.deepEqual(i.attachments.map(f => persisted.feedbackFiles[f.id][0]), [image, payload]);

    await setup({ ...persisted, width: 360 });
    await project();
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await currentLayer().getByRole('button', { name: '页面交付', exact: true }).click();
    await currentLayer().getByRole('button', { name: '反馈', exact: true }).click();
    await currentLayer().getByText(/成果 a1.*需要修改.*请对照截图和修改记录/).waitFor();
    await currentLayer().getByRole('button', { name: '验收截图.png', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth === 1);
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await back();
    await currentLayer().getByRole('button', { name: '设计决定', exact: true }).click();
    await currentLayer().getByRole('button', { name: '反馈', exact: true }).click();
    await currentLayer().getByText(/采用哪个方案.*采用组合方案.*这段文字正常粘贴/).waitFor();
    await currentLayer().getByRole('button', { name: '决定截图.png', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth === 1);
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await currentLayer().getByRole('button', { name: '决定记录.txt', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '决定记录.txt' });
    await dialog.getByText('文本附件内容').waitFor();
    await dialog.getByRole('button', { name: '保存到本机' }).click();
    await dialog.getByRole('status').filter({ hasText: '已保存' }).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.find(c => c.name === 'files.saveAs').input), { suggestedName: '决定记录.txt', data: '文本附件内容' });
  });
  const addMissedReview = () => page.evaluate(() => {
    const project = fixture.project;
    project.revision++;
    project.tasks.unshift({ ...structuredClone(project.tasks[0]), id: 'missed', title: '补到的验收', updatedAt: new Date().toISOString() });
    fixture.calls.length = 0;
  });
  const overviewReads = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.overview').length);
  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await setup({ clock: true });
  await test('returning to a visible document recovers a missed review once across visibility and focus events', async () => {
    const hide = hidden => page.evaluate(hidden => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await hide(true);
    await addMissedReview();
    await page.clock.fastForward(2100);
    await refocus();
    assert.equal(await overviewReads(), 0);
    await hide(false);
    await row('补到的验收').waitFor();
    await refocus();
    assert.deepEqual(await page.evaluate(() => fixture.calls.map(c => c.name)), ['workspace.overview']);
  });
  await setup({ clock: true });
  await test('focus reuses an in-flight workspace open without showing the manual refresh spinner', async () => {
    await addMissedReview();
    await page.clock.fastForward(2100);
    await page.evaluate(() => { fixture.delayOverview = true; fixture.openWorkspace(); });
    await page.waitForFunction(() => !!fixture.finishOverview);
    await refocus();
    assert.equal(await overviewReads(), 1);
    assert.equal(await page.locator('.top button.spin').count(), 0);
    await page.evaluate(() => fixture.finishOverview());
    await row('补到的验收').waitFor();
  });
  await setup({ clock: true });
  await test('focus sync waits for draft edits and preserves the expanded review, editor and selection', async () => {
    const body = await openReview();
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    const input = body.getByRole('textbox', { name: '修改意见' });
    await addMissedReview();
    await page.clock.fastForward(2100);
    await input.fill('请调整按钮位置');
    await input.evaluate(e => { e.setSelectionRange(2, 4); window.originalEditor = e; });
    await refocus();
    assert.equal(await overviewReads(), 0);
    await page.clock.fastForward(300);
    await refocus();
    await row('补到的验收').waitFor();
    assert.equal(await overviewReads(), 1);
    assert.equal(await row('页面交付').getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await input.evaluate(e => [e === originalEditor, e === document.activeElement, e.selectionStart, e.selectionEnd, e.value]),
      [true, true, 2, 4, '请调整按钮位置']);
  });
  await setup({ clock: true });
  await test('a zero-width panel skips polling and catches up when its container reopens', async () => {
    await page.evaluate(() => new Promise(resolve => {
      const panel = document.getElementById('panel');
      const observer = new ResizeObserver(([entry]) => {
        if (!entry.contentRect.width) { observer.disconnect(); resolve(); }
      });
      observer.observe(panel);
      panel.style.display = 'none';
    }));
    await addMissedReview();
    await page.clock.fastForward(16000);
    assert.equal(await overviewReads(), 0);
    await page.evaluate(() => document.getElementById('panel').style.removeProperty('display'));
    await row('补到的验收').waitFor();
    assert.equal(await overviewReads(), 1);
  });
  await setup({ clock: true });
  await test('visible polling recovers a missed review and clears the background failure notice without a push', async () => {
    await addMissedReview();
    await page.evaluate(() => { fixture.overviewFailures = 3; });
    await page.clock.fastForward(16000);
    const notice = page.getByRole('status').filter({ hasText: '当前显示上次的内容' });
    await notice.waitFor();
    assert.equal(await overviewReads(), 3);
    await page.clock.fastForward(15000);
    await row('补到的验收').waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await overviewReads(), 4);
  });
  await setup({ inboxBatch: true, width: 400 });
  await test('background overview retries silently, retains content on failure and clears the notice after recovery', async () => {
    const failReads = (count, name) => page.evaluate(([count, name]) => {
      fixture.calls.length = 0; fixture.overviewFailures = count; fixture.project.ref.name = name; fixture.emit();
    }, [count, name]);
    const attempts = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.overview').length);
    await failReads(1, '更新后的项目');
    await page.waitForFunction(() => fixture.overviewFailures === 0);
    assert.equal(await page.locator('.toast').count(), 0);
    await page.getByText('更新后的项目', { exact: true }).first().waitFor();
    assert.equal(await attempts(), 2);
    await failReads(3, '恢复后的项目');
    const notice = page.getByRole('status').filter({ hasText: '当前显示上次的内容' });
    await notice.waitFor();
    assert.equal(await attempts(), 3);
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.ok(await page.getByText('更新后的项目', { exact: true }).first().isVisible());
    await notice.getByRole('button', { name: '重试' }).click();
    await page.getByText('恢复后的项目', { exact: true }).first().waitFor();
    assert.equal(await notice.count(), 0);
  });
  await setup({ inboxBatch: true, width: 400 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await page.mouse.move(1, 1); // Let Edge acknowledge its first native input before timing panel actions.
  await test('narrow inbox starts with three rows and no dock, expands and collapses the rest', async () => {
    assert.equal(await rail().locator('[data-inbox-row]').count(), 3);
    assert.equal(await dock().count(), 0);
    await rail().getByRole('button', { name: '再看 2 条' }).click();
    assert.equal(await rail().locator('[data-inbox-row]').count(), 5);
    await rail().getByRole('button', { name: '收起' }).click();
    await rail().getByRole('button', { name: '再看 2 条' }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.home-layer .inbox [data-inbox-row]').length === 3);
  });
  const resumeOptions = { inboxBatch: true, inboxResume: true };
  await setup({ ...resumeOptions, width: 1040 });
  await test('pending acceptance stays open when its workspace panel is shown or remounted', async () => {
    const title = '附属机器工具服务';
    const workspace = count => rail().locator('.pill').filter({ hasText: String(count) });
    const acceptance = area => area.getByText('成果 a1', { exact: true });
    const storage = () => page.evaluate(() => fixture.stored);
    const reads = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.overview').length);
    const refreshWith = async operation => {
      const before = await reads();
      await operation();
      await page.waitForFunction(n => fixture.calls.filter(c => c.name === 'workspace.overview').length > n, before);
    };
    await openReview(title);
    await workspace(5).waitFor();
    await review(title).check();
    await dock().getByRole('button', { name: '已选 4 条 · 1 个项目', exact: true }).waitFor();
    await page.waitForFunction(() => Object.keys(fixture.stored['panel.feedbackState']?.p1?.entries ?? {}).length === 4);
    const drafts = (await storage())['panel.feedbackState'];
    await refreshWith(() => page.evaluate(() => { setTimeout(() => fixture.emit(), 0); }));
    await refreshWith(() => page.getByRole('button', { name: '刷新', exact: true }).click());
    await page.waitForFunction(() => !document.querySelector('.top button.spin'));
    await page.evaluate(() => { fixture.project.tasks.reverse(); fixture.emit(); });
    await rail().locator('.irow').nth(1).getByRole('button', { name: '项目内沉淀和共享 skill', exact: true }).waitFor();
    const stable = async () => {
    assert.equal(await rail().locator('.fold-h').count(), 0);
      assert.equal(await row(title).getAttribute('aria-expanded'), 'true');
      await acceptance(currentLayer()).waitFor();
      assert.deepEqual((await storage())['panel.feedbackState'], drafts);
    };
    await stable();
    await currentLayer().getByRole('button', { name: '任务详情', exact: true }).click();
    await currentLayer().getByRole('button', { name: '目标', exact: true }).waitFor();
    await back();
    await stable();
    await setup({ ...resumeOptions, width: 1040, stored: await storage() });
    await stable();
    await refreshWith(() => page.evaluate(() => fixture.openWorkspace()));
    const wide = await acceptance(currentLayer()).isVisible();
    assert.equal(await rail().locator('.fold-h').count(), 0);
    await page.evaluate(() => { fixture.project.tasks[0].acceptance.forEach(a => { a.status = 'passed'; }); fixture.emit(); });
    await row(title).waitFor({ state: 'hidden' });
    await workspace(4).waitFor();
    await acceptance(currentLayer()).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = currentLayer().getByRole('heading', { name: '当前设备', exact: true });
    await settings.waitFor();
    await refreshWith(() => page.evaluate(() => fixture.openWorkspace()));
    await settings.waitFor({ state: 'hidden' });

    await setup(resumeOptions);
    await rail().getByRole('button', { name: '再看 2 条', exact: true }).click();
    await openReview(title);
    await setup({ ...resumeOptions, stored: await storage() });
    const narrow = await row(title).getAttribute('aria-expanded') === 'true';
    if (narrow) await acceptance(rail()).waitFor();
    assert.equal(await rail().locator('.fold-h').count(), 0);
    await rail().getByRole('button', { name: '收起', exact: true }).click();
    if (narrow) await row(title).click();
    await setup({ ...resumeOptions, stored: await storage() });
    assert.equal(await row(title).getAttribute('aria-expanded'), 'false');
    assert.equal(await rail().getByRole('button', { name: '再看 2 条', exact: true }).count(), 1);
    assert.equal(await rail().locator('.fold-h').count(), 0);
    assert.deepEqual({ wideAfterWorkspaceOpen: wide, narrowAfterRemount: narrow }, { wideAfterWorkspaceOpen: true, narrowAfterRemount: true });
  });
  await setup({ inboxBatch: true, delegatedFeedback: true, width: 360 });
  await test('narrow home inbox aligns status, text and arrows across row types', async () => {
    const longTitle = '工作间首页导航、项目进度卡片和移动端界面的布局统一方案';
    await page.evaluate(title => {
      fixture.live.agents = [];
      fixture.emitAgents();
      fixture.removedProjects = ['p2'];
      fixture.links.name = '本机工作间';
      fixture.links.peers[0].name = '海边工作间';
      fixture.project.ref.name = 'AgentBoat';
      fixture.project.tasks.find(t => t.id === 'd1').title = title;
      fixture.emit();
    }, longTitle);
    const remote = rail().getByRole('button', { name: '海边工作间，2 条待处理', exact: true });
    await remote.click();
    assert.equal(await remote.getAttribute('aria-expanded'), 'false');
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.waitForFunction(() => !document.querySelector('#inbox-workspace-local [data-leaving]'));
    const rows = rail().locator('#inbox-workspace-local .irow-h');
    const positions = () => rows.evaluateAll(nodes => nodes.map(node => {
      const box = selector => node.querySelector(selector).getBoundingClientRect();
      const lead = box('input, .dot'), title = box('.body>.trunc'), subtitle = box('.body>:nth-child(2)'), arrow = box('.chev');
      return [lead.x + lead.width / 2, title.x, subtitle.x, arrow.x, lead.y + lead.height / 2 - title.y, arrow.y + arrow.height / 2 - title.y];
    }));
    const baseline = await positions();
    assert.equal(baseline.length, 3);
    for (const position of baseline) assert.deepEqual(position, baseline[0]);
    assert.ok(await row(longTitle).locator('.body>.trunc').evaluate(e => e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis'));
    const color = control => control.evaluate(e => getComputedStyle(e.closest('.irow-h')).backgroundColor);
    await row(longTitle).hover();
    const hover = await color(row(longTitle));
    assert.notEqual(hover, 'rgba(0, 0, 0, 0)');
    await review('页面交付').hover();
    assert.equal(await color(review('页面交付')), hover);
    await review('页面交付').check();
    await dock().getByRole('button', { name: '已选 2 条 · 1 个项目', exact: true }).waitFor();
    await row('页面交付').click();
    await rail().getByText('成果 a1', { exact: true }).waitFor();
    assert.deepEqual(await positions(), baseline);
  });
  await setup({ inboxBatch: true, delegatedFeedback: true, width: 360 });
  await test('home inbox groups by workspace ID and keeps hidden entries selectable', async () => {
    const toggle = id => rail().locator(`[aria-controls=inbox-workspace-${id}]`);
    const group = id => rail().locator(`#inbox-workspace-${id}`);
    const entry = id => group(id).getByRole('button', { name: '对方页面交付', exact: true });
    const titles = id => group(id).locator('[data-inbox-row]').evaluateAll(rows => rows.map(e => e.getAttribute('aria-label')));
    const count = () => rail().locator('.sec-h .pill').innerText();
    await page.evaluate(() => {
      const [up, down] = fixture.links.peers;
      fixture.links.name = '本机工作间';
      fixture.projects[0].ref.name = 'AgentBoat';
      up.name = '海边工作间'; down.name = '设计工作间';
      up.report.projects[0].name = 'SeaSearch';
      const copy = structuredClone(up.report.projects[0]);
      copy.feedback.tasks = copy.feedback.tasks.slice(0, 1);
      copy.feedback.tasks[0].acceptance[0].title = '设计工作间成果';
      down.report.projects = [copy];
      fixture.emit();
    });
    await rail().getByRole('button', { name: '海边工作间，2 条待处理', exact: true }).waitFor();
    assert.equal(await count(), '8');
    assert.equal(await toggle('local').getAttribute('aria-label'), '本机工作间，5 条待处理');
    assert.equal(await toggle('peer-down').getAttribute('aria-label'), '设计工作间，1 条待处理');
    assert.deepEqual(await titles('peer-up'), ['对方页面交付']);
    await rail().getByRole('button', { name: '再看 3 条', exact: true }).click();
    assert.deepEqual(await titles('peer-up'), ['对方页面交付', '对方设计决定']);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await toggle('peer-up').focus();
    await page.keyboard.press('Enter');
    assert.equal(await count(), '8');
    assert.equal(await toggle('peer-up').getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle('peer-up').getAttribute('aria-label'), '海边工作间，2 条待处理');
    assert.equal(await entry('peer-up').count(), 0);
    assert.equal(await toggle('local').getAttribute('aria-expanded'), 'true');
    assert.equal(await toggle('peer-down').getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Tab');
    assert.equal(await toggle('peer-down').evaluate(e => e === document.activeElement), true);
    await group('local').locator('[data-inbox-row]').last().focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await entry('peer-down').evaluate(e => e === document.activeElement), true);
    await rail().getByRole('button', { name: '收起', exact: true }).click();
    await rail().getByRole('button', { name: '再看 2 条', exact: true }).waitFor();
    await rail().getByRole('button', { name: '全选验收', exact: true }).click();
    await dock().getByRole('button', { name: '已选 6 条 · 4 个项目', exact: true }).waitFor();
    const sheets = () => page.evaluate(() => fixture.stored['panel.feedbackState']);
    await page.waitForFunction(() => !!fixture.stored['panel.feedbackState']?.['["down","p1"]']);
    const saved = await sheets();
    assert.deepEqual(Object.keys(saved).sort(), ['["down","p1"]', '["up","p1"]', 'p1', 'p2']);
    await page.evaluate(() => { fixture.links.peers[0].name = fixture.links.peers[1].name; fixture.emit(); });
    await rail().getByRole('button', { name: '设计工作间，2 条待处理', exact: true }).waitFor();
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.top button.spin'));
    assert.deepEqual(await sheets(), saved);
    assert.equal(await count(), '8');
    assert.equal(await toggle('peer-up').getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle('peer-down').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await entry('peer-down').click();
    await group('peer-down').getByText('设计工作间成果', { exact: true }).waitFor();
    await toggle('peer-up').press('Space');
    const identities = await Promise.all(['peer-up', 'peer-down'].map(id => entry(id).getAttribute('data-inbox-row')));
    assert.deepEqual(identities.map(id => JSON.parse(JSON.parse(id)[0])), [['up', 'p1'], ['down', 'p1']]);
    await entry('peer-up').click();
    await group('peer-up').getByText('成果 remote-a', { exact: true }).waitFor();
    assert.equal(await group('peer-up').getByRole('checkbox', { name: /选择验收/ }).isChecked(), true);
    await entry('peer-up').focus();
    await toggle('peer-up').evaluate(e => e.click());
    assert.equal(await toggle('peer-up').evaluate(e => e === document.activeElement), true);
    await page.setViewportSize({ width: 1040, height: 900 });
    await page.locator('.home.wide').waitFor();
    assert.equal(await page.locator('.wide-pane').count(), 0);
    assert.deepEqual(await sheets(), saved);
    await page.waitForFunction(() => fixture.stored['panel.home']?.collapsedInboxGroups.includes('peer-up'));
    const stored = await page.evaluate(() => fixture.stored);
    stored['panel.home'].at -= 60 * 60_000;
    await setup({ inboxBatch: true, delegatedFeedback: true, width: 360, stored });
    assert.equal(await toggle('peer-up').getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle('local').getAttribute('aria-expanded'), 'true');
  });
  await setup({ inboxBatch: true, width: 400 });
  await test('reopening an inline review uses the overview until the current task arrives', async () => {
    await openReview();
    await row('页面交付').click();
    await page.evaluate(() => {
      fixture.delayProject = 'p1';
      fixture.prune();
      fixture.project.tasks[0].acceptance[0].details = '打开新提交的成果';
    });
    await row('页面交付').click();
    const body = rail().locator('.irow.open .irow-b');
    await body.getByText('成果 a1', { exact: true }).waitFor();
    assert.equal(await body.getByRole('button').count(), 0);
    await page.evaluate(() => fixture.finishRead());
    await body.getByText('打开新提交的成果', { exact: true }).waitFor();
    assert.equal(await body.getByText(/^第 \d+ 版$/).count(), 0);
    await row('页面交付').click();
  });
  await setup({ inboxBatch: true, width: 1040 });
  await test('missing or lost local feedback receipts persist across reopen, reject mismatched proof, and retry idempotently', async () => {
    await review('页面交付').check();
    await page.evaluate(() => { fixture.noWrite = true; });
    await dock().getByRole('button', { name: '提交 2 条' }).click();
    await page.getByRole('alert').filter({ hasText: '缺少匹配的写入凭证' }).waitFor();
    const stored = await page.evaluate(() => fixture.stored);
    const original = stored['panel.feedbackState'].p1.attempt.input;
    await setup({ stored, width: 1040 });
    await page.getByRole('alert').filter({ hasText: '缺少匹配的写入凭证' }).waitFor();
    await page.evaluate(id => fixture.project.requests.push({ id, fingerprint: 'different' }), original.requestId);
    await retrySubmission().click();
    await page.waitForFunction(() => fixture.stored['panel.feedbackState'].p1.attempt.rejected === true);
    assert.equal(await review('页面交付').isChecked(), true);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').length), 0);
    assert.deepEqual(await page.evaluate(() => fixture.stored['panel.feedbackState'].p1.attempt.input), original);
    // Recover via same requestId when receipt was missing, and recognize an already-committed lost receipt without resending.
    await setup({ stored, width: 1040 });
    await page.evaluate(() => { fixture.noWrite = false; fixture.loseFeedbackReceipt = true; fixture.delayOverview = true; });
    await retrySubmission().click();
    await page.getByRole('alert').filter({ hasText: '回执丢失' }).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback')[0].input.requestId), original.requestId);
    await retrySubmission().click();
    await savedFeedback().waitFor({ state: 'hidden' });
    await rail().locator('.irow.submitted').waitFor({ state: 'detached' });
    assert.equal(await review('页面交付').count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').length), 1);
  });
  await setup({width:1040});
  await test('two open panels merge different items, refuse stale undo, and retain the latest draft after reopen', async()=>{
    const hub=await browser.newPage(); await hub.addScriptTag({content:draftModel+';globalThis.fixtureDraftModel=draftModel;globalThis.sheets={};'});
    await setup({width:1040,inboxBatch:true},hub);const first=page;
    await review('页面交付').check();
    await hub.waitForFunction(()=>Object.keys(sheets.p1?.entries??{}).length===2);
    page=undefined;await setup({width:1040,inboxBatch:true},hub);const second=page;
    await review('移动端交付').check();await hub.waitForFunction(()=>!!sheets.p2);
    page=first;const body=await openReview();await body.getByRole('button',{name:'需要修改',exact:true}).first().click();
    await hub.waitForFunction(()=>Object.values(sheets.p1.entries).some(d=>d.result==='changes_requested'));
    page=second;await review('页面交付').uncheck();
    await page.getByRole('alert').filter({hasText:'另一个面板'}).waitFor();
    await setup({width:1040,inboxBatch:true},hub);
    await dock().getByRole('button',{name:'提交 3 条'}).waitFor();assert.equal(await review('移动端交付').isChecked(),true);
    assert.equal(await review('页面交付').evaluate(el=>el.indeterminate),true);
    await first.close();await hub.close();
  });
  await setup({width:1040});
  await test('durable prepare failure never sends a write',async()=>{
    await review('页面交付').check();await page.evaluate(()=>{fixture.failPrepare=true;});
    await dock().getByRole('button',{name:'提交 2 条'}).click();
    await page.getByRole('alert').filter({hasText:'请求记录未保存'}).waitFor();
    assert.equal(await review('页面交付').isChecked(),true);
    assert.equal(await page.evaluate(()=>fixture.calls.filter(c=>c.name==='project.feedback').length),0);
  });
  await setup({width:1040,inboxBatch:true});
  await test('9+1 partial result is visible before the slow overview; no project pre-read',async()=>{
    await page.evaluate(async()=>{
      const [first,second]=fixture.projects;
      first.ref.id='a'.repeat(24);second.ref.id='b'.repeat(24);
      const seed=first.tasks[0].acceptance[0];
      first.tasks[0].acceptance=Array.from({length:8},(_,i)=>({...seed,id:'item-'+i,revision:2,fingerprint:String(i+1).padStart(64,'0')}));
      fixture.emit();
    });
    await rail().getByRole('button',{name:'全选验收'}).click();
    await dock().getByRole('button',{name:'提交 10 条'}).waitFor();
    await page.evaluate(()=>{fixture.failFeedback=fixture.delayFeedback=fixture.projects[0].ref.id;fixture.delayOverview=true;fixture.calls.length=0;});
    await dock().getByRole('button',{name:'提交 10 条'}).click();
    await page.waitForFunction(()=>!!fixture.finishFeedback && fixture.projects[1].requests.length===1);
    const busy = dock().getByRole('button',{name:'提交 10 条'});
    assert.equal(await busy.getAttribute('aria-busy'), 'true');
    assert.equal(await busy.isDisabled(), true);
    assert.equal(await busy.innerText(), '提交 10 条');
    assert.equal(await page.getByText(/正在准备提交|正在保存提交记录|正在提交…|已写入，正在更新选择/).count(), 0);
    const start=Date.now();await page.evaluate(()=>fixture.finishFeedback());
    await page.getByRole('alert').filter({hasText:'其余已提交 1 条'}).waitFor({timeout:1800});
    assert.ok(Date.now()-start<1800);
    const calls=await page.evaluate(()=>fixture.calls);assert.equal(calls.filter(c=>c.name==='project.read').length,0);
    assert.deepEqual(calls.filter(c=>c.name==='project.feedback').map(c=>c.input.items.length).sort((a,b)=>b-a),[9,1]);
    await retrySubmission().waitFor();
    assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.name==='workspace.overview')),false);
  });
  await setup({width:1040});
  await test('home and settings share the bound main status, time and color',async()=>{
    for(const [state,label,tone] of [['work','工作中 · 5 分钟前开始','work'],['need','等你 · 5 分钟前开始','need'],['idle','待命',''],['offline','离线',''],['unknown','在线','ok']]) {
      await page.evaluate(state=>{fixture.live.main={handle:fixture.workspace.session.handle,status:{state,since:Date.now()-300000}};fixture.emitAgents();},state);
      const lead=page.locator('[data-workspace=self] .lead');
      await lead.getByText(new RegExp(label.replace(' · ',' . '))).waitFor();
      assert.equal((await lead.locator('.dot').getAttribute('class')).trim(),('dot '+tone).trim());
      if (state==='work') {await page.getByRole('button',{name:'设置',exact:true}).click();await currentLayer().locator('.lead').getByText(/工作中 · 5 分钟前开始/).waitFor();await home();}
    }
  });
  await test('主 agent 默认选 bot，两种表单互斥，选择已有 bot 只传本机 ID', async () => {
    await setup({ bot: true });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const manage = page.getByRole('button', { name: '管理主 agent' });
    assert.match(await manage.innerText(), /当前 bot · Codex.*预计恢复/);
    await manage.click();
    const change = currentLayer().getByRole('button', { name: '更换' });
    await change.waitFor();
    assert.equal(await currentLayer().locator('select,.kv,[role=tab]').count(), 0);
    assert.doesNotMatch(await currentLayer().innerText(), /已写入职责说明|hooks|在线会话/);
    await currentLayer().getByRole('button', { name: '诊断与绑定详情' }).click();
    await currentLayer().getByText('已写入职责说明', { exact: false }).waitFor();
    assert.match(await currentLayer().innerText(), /备份位置：\/fixture\/plugin-data\/bot-soul-backups\/original.md/);
    await currentLayer().getByRole('button', { name: '更换' }).click();
    const layer = currentLayer(), botTab = layer.getByRole('tab', { name: '本机 Bot', exact: true });
    assert.equal(await botTab.getAttribute('aria-selected'), 'true');
    await layer.getByLabel('Bot', { exact: true }).waitFor();
    for (const label of ['工作区', '待命工作区', 'Agent']) assert.equal(await layer.getByLabel(label, { exact: true }).count(), 0);
    assert.equal(await layer.getByRole('button', { name: '创建并绑定' }).count(), 0);
    await layer.getByRole('tab', { name: '新建会话' }).click();
    await layer.getByLabel('工作区', { exact: true }).waitFor();
    await layer.getByLabel('Agent', { exact: true }).waitFor();
    await layer.getByRole('button', { name: '创建并绑定' }).waitFor();
    assert.equal(await layer.getByLabel('Bot', { exact: true }).count(), 0);
    assert.equal(await layer.getByRole('button', { name: '设为主 agent' }).count(), 0);
    await botTab.click();
    assert.equal(await layer.getByLabel('Bot 代理').inputValue(), 'antigravity');
    assert.deepEqual(await layer.getByLabel('Bot 代理').locator('option').evaluateAll(options => options.map(o => o.value)), ['antigravity', 'grok']);
    await layer.getByRole('button', { name: '设为主 agent' }).click();
    await currentLayer().getByText(/等待接管绑定 · 工作管家/).waitFor();
    const choice = await page.evaluate(() => fixture.calls.find(c => c.name === 'workspace.agent.switch').input);
    assert.deepEqual(choice, { revision: 1, mode: 'bot', botId: 'new-bot', agent: 'antigravity' });
    await setup({ availableBot: true });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理主 agent' }).click();
    await currentLayer().getByRole('button', { name: '更换' }).click();
    assert.equal(await currentLayer().getByRole('tab', { name: '新建会话' }).getAttribute('aria-selected'), 'true');
    assert.equal(await currentLayer().getByRole('button', { name: '设为主 agent' }).count(), 0);
  });
  await test('首次 bot 设置预览、错误和一键绑定，Codex 提示按需显示，绑定后修复 hooks', async () => {
    await setup({ unbound: true, availableBot: true, firstSetup: true });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理主 agent' }).click();
    const layer = currentLayer(), tab = layer.getByRole('tab', { name: '本机 Bot', exact: true });
    const confirm = layer.getByRole('button', { name: '设为主 agent' });
    const hookPath = '/fixture/custom-codex/hooks.json';
    await confirm.waitFor();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    assert.equal(await layer.locator('.setup-paths').count(), 0);
    await layer.getByRole('button', { name: '首次配置与高级选项' }).click();
    await layer.getByText('/fixture/.agents/skills/agentboat-workspace', { exact: true }).waitFor();
    await layer.getByText(hookPath, { exact: true }).waitFor();
    assert.equal(await layer.getByText(/输入 \/hooks/).count(), 0);
    await layer.getByLabel('Bot 代理').selectOption('claude');
    assert.equal(await layer.getByText(/输入 \/hooks/).count(), 0);
    await layer.getByLabel('Bot 代理').selectOption('codex');
    await layer.getByText(/SessionStart、PreToolUse 和 Stop.*Codex 会话所在 PATH 可运行 Node ≥22/).waitFor();
    await layer.getByLabel('Bot 代理').selectOption('antigravity');
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => ['workspace.agent.switch', 'workspace.setup'].includes(c.name)).length), 0);
    await page.evaluate(() => { fixture.failSetup = true; });
    await confirm.click();
    const failure = layer.getByRole('alert').filter({ hasText: '写入失败' });
    assert.match(await failure.innerText(), /custom-codex\/hooks\.json[\s\S]*备份位置：\/fixture\/\.agentboat\/backups\/setup-retry/);
    assert.equal(await page.evaluate(() => fixture.workspace.takeover), undefined);
    await page.evaluate(() => { fixture.delayBot = true; });
    await confirm.click();
    await layer.getByText(/正在启动对话 · 工作管家/).waitFor();
    await page.evaluate(() => fixture.finishBot());
    await layer.getByText(/等待接管绑定 · 工作管家/).waitFor();
    await page.evaluate(() => {
      delete fixture.workspace.takeover;
      Object.assign(fixture.workspace, { runId: 'run_new_bot', bot: { id: 'new-bot', name: '工作管家', agent: 'antigravity' },
        session: { handle: 'bot-side-chat', title: '新接管对话', agent: 'antigravity', online: 'online' } });
      fixture.emit();
    });
    await layer.getByRole('button', { name: '诊断与绑定详情' }).click();
    await layer.getByText('run_new_bot', { exact: true }).waitFor();
    await layer.getByText('bot-side-chat', { exact: true }).waitFor();
    assert.equal(await layer.getByText(/输入 \/hooks/).count(), 0);
    await page.evaluate(() => {
      fixture.projectUsesCodex = true;
      fixture.setup.paths = [fixture.setup.codexHooks];
      fixture.setup.confirmation = 'b'.repeat(64);
      fixture.emit();
    });
    await layer.getByText(hookPath, { exact: true }).waitFor();
    await layer.getByRole('button', { name: '确认修复' }).click();
    await layer.getByText(/SessionStart、PreToolUse 和 Stop/).waitFor();
    assert.equal(await layer.getByRole('button', { name: '确认修复' }).count(), 0);
    const actions = await page.evaluate(() => fixture.calls.filter(c => ['workspace.agent.switch', 'workspace.setup'].includes(c.name)));
    assert.deepEqual(actions.map(c => c.input.setupConfirmation ?? c.input.confirmation), ['a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)]);
  });
  await test('自定义 Codex 目录保存后更新预览，首次绑定在线或新会话都带确认凭据', async () => {
    for (const mode of ['existing', 'new']) {
      await setup({ unbound: true, emptyBots: true, firstSetup: true });
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '管理主 agent' }).click();
      const layer = currentLayer();
      if (mode === 'existing') await layer.getByRole('tab', { name: '已有会话' }).click();
      const action = layer.getByRole('button', { name: mode === 'existing' ? '设为主 agent' : '创建并绑定', exact: true }).first();
      await action.waitFor();
      await layer.getByRole('button', { name: '首次配置与高级选项' }).click();
      const field = layer.getByLabel('CODEX_HOME'), save = layer.getByRole('button', { name: '保存 Codex 目录' });
      assert.equal(await field.inputValue(), '/fixture/custom-codex');
      await field.fill('../relative');
      assert.equal(await action.isDisabled(), true);
      await save.click();
      await layer.getByRole('alert').filter({ hasText: '完整绝对路径' }).waitFor();
      assert.equal(await page.evaluate(() => fixture.stored['workspace.setup.codexHome']), undefined);
      await field.fill('/fixture/chosen-codex');
      await save.click();
      await layer.getByText('/fixture/chosen-codex/hooks.json', { exact: true }).waitFor();
      await action.click();
      await layer.getByText(/等待接管绑定/).waitFor();
      const request = await page.evaluate(() => fixture.calls.find(c => c.name === 'workspace.agent.switch').input);
      assert.equal(request.mode, mode);
      assert.equal(request.setupConfirmation, 'c'.repeat(64));
    }
  });
  await test('settings details show available data while reads are pending and recover locally', async () => {
    await setup({ coldMain: true, holdAgents: true, hermes: true });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const manage = page.getByRole('button', { name: '管理主 agent' });
    assert.match(await manage.innerText(), /正在获取状态/);
    const hold = name => page.evaluate(name => { delete fixture.finishRead; fixture.holdRead = name; }, name);
    const finish = ok => page.evaluate(ok => fixture.finishRead(ok), ok);
    await hold('workspace.agent.targets');
    await manage.click();
    const detail = currentLayer();
    await detail.getByRole('status', { name: '正在读取' }).waitFor();
    assert.match(await detail.innerText(), /统筹会话/);
    await detail.getByText('诊断与绑定详情').click();
    await detail.getByText('run_main', { exact: true }).waitFor();
    await finish(false);
    await detail.getByText('在线会话暂时无法读取').waitFor();
    await detail.getByRole('button', { name: '重试' }).click();
    await currentLayer().getByRole('button', { name: '更换' }).click();
    await detail.getByRole('tab', { name: '已有会话' }).click();
    await detail.getByText('甲会话').waitFor();
    await back();
    await hold('workspace.connections');
    await page.getByRole('button', { name: 'Hermes', exact: true }).click();
    await detail.getByRole('status', { name: '正在读取' }).waitFor();
    await detail.getByText('未检查', { exact: true }).waitFor();
    assert.equal(await detail.getByRole('button', { name: '保存' }).count(), 0);
    await finish(false);
    await detail.getByText('连接设置暂时无法读取').waitFor();
    await hold('workspace.hermesApprovalMode');
    await detail.getByRole('button', { name: '重试' }).click();
    await detail.getByText('正在读取审批方式…').waitFor();
    const address = detail.getByLabel('对方的地址', { exact: true });
    assert.equal(await address.inputValue(), 'http://127.0.0.1:1234');
    await address.fill('http://127.0.0.1:4321');
    await finish(true);
    await detail.getByText('电脑操作的批准：smart').waitFor();
    assert.equal(await address.inputValue(), 'http://127.0.0.1:4321');
    await hold('workspace.connections');
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => typeof fixture.finishRead === 'function');
    await finish(false);
    await detail.getByText('连接设置暂时无法读取').waitFor();
    assert.equal(await address.inputValue(), 'http://127.0.0.1:4321');
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.connections').map(c => c.input.operation)), ['read', 'read', 'read']);
  });
  await setup({inboxBatch:true,width:400});
  await test('narrow rows expand together and share one persisted draft with the dock', async () => {
    await row('设计决定').click();
    await rail().getByRole('radio', { name: '方案一' }).check();
    assert.equal(await page.locator('.pane').count(), 0);
    await dock().getByRole('button', { name: '提交 1 条' }).waitFor();
    const body = await openReview();
    assert.equal(await row('设计决定').getAttribute('aria-expanded'), 'true');
    await body.getByRole('button', { name: '通过', exact: true }).first().click();
    const passNote = body.getByRole('textbox', { name: '通过留言（选填）' }).first();
    await passNote.fill('请继续完善页面');
    await review('页面交付').check();
    assert.equal(await rail().getByRole('button', { name: '通过', exact: true, pressed: true }).count(), 2);
    assert.equal(await passNote.inputValue(), '请继续完善页面');
    await body.getByRole('button', { name: '这 2 项全部通过' }).click();
    assert.equal(await passNote.inputValue(), '请继续完善页面');
    await rail().getByRole('button', { name: '需要修改', exact: true }).first().click();
    assert.equal(await review('页面交付').evaluate(e => e.indeterminate), true);
    assert.equal(await dock().getByRole('button', { name: '提交 3 条' }).isDisabled(), true);
    assert.equal(await rail().getByRole('textbox', { name: '修改意见' }).inputValue(), '');
    await rail().getByRole('textbox', { name: '修改意见' }).fill('请调整标题');
    assert.equal(await dock().getByRole('button', { name: '提交 3 条' }).isEnabled(), true);
    await dock().getByRole('button', { name: '已选 3 条 · 1 个项目' }).click();
    assert.equal(await dock().getByRole('button', { name: /^移除/ }).count(), 3);
    await page.keyboard.press('Escape');
    assert.equal(await dock().getByRole('button', { name: /^移除/ }).count(), 0);
    await page.waitForFunction(() => Object.values(fixture.stored['panel.feedbackState']?.p1?.entries ?? {}).length === 3);
  });
  await setup({ inboxBatch: true, width: 400, manyProjects: true, idleProjects: true });
  await test('background patch preserves row, fold, editor, cursor and focus while new rows appear', async () => {
    const body = await openReview();
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    const fold = page.getByRole('button', { name: /^还没有任务的项目/ });
    await fold.click();
    const input = body.getByRole('textbox', { name: '修改意见' });
    await input.fill('要保留正在写的意见');
    await input.evaluate(e => { e.setSelectionRange(3, 6); window.originalEditor = e; window.originalRow = e.closest('.irow'); });
    await page.evaluate(() => {
      const a = fixture.live.agents[0]; fixture.live.agents.unshift({ ...a, id: 'new', title: '新到一件' }); fixture.emitAgents();
    });
    await row('新到一件').waitFor();
    assert.equal(await fold.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await input.evaluate(e => [e === originalEditor, e.closest('.irow') === originalRow, e === document.activeElement, e.selectionStart, e.selectionEnd, e.value]),
      [true, true, true, 3, 6, '要保留正在写的意见']);
  });
  await setup({ inboxBatch: true, width: 400, longInbox: true });
  await test('grouped submit records rows before removal and preserves the scroller', async () => {
    await rail().getByRole('button', { name: /^再看 / }).click();
    await rail().getByRole('button', { name: '全选验收' }).click();
    const layer = page.locator('.home-layer');
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => !document.querySelector('.home-layer .irows')
      .getAnimations({ subtree: true }).some(a => a.pending || a.playState === 'running'));
    const scroll = await layer.evaluate(e => { e.scrollTop = 360; return e.scrollTop; });
    assert.equal(scroll, 360);
    // Removing 全选验收 changes the header height, so compare the visible row, not scrollTop.
    const rowTop = () => row('待回复 5').evaluate(e => e.getBoundingClientRect().top - e.closest('.home-layer').getBoundingClientRect().top);
    const before = await rowTop();
    await page.evaluate(() => {
      fixture.delayFeedback = true;
      const observer = new MutationObserver(() => {
        const slot = document.querySelector('.row-slot[data-leaving]');
        if (!slot) return;
        window.exitFrames = slot.getAnimations()[0]?.effect.getKeyframes().map(frame => frame.gridTemplateRows);
        observer.disconnect();
      });
      observer.observe(document.querySelector('.home-layer'), { attributes: true, attributeFilter: ['data-leaving'], subtree: true });
    });
    await dock().getByRole('button', { name: '提交 14 条' }).click();
    await dock().getByRole('button', { name: '提交 14 条' }).waitFor({ state: 'visible' });
    assert.equal(await dock().getByRole('button', { name: '提交 14 条' }).isDisabled(), true);
    await page.waitForFunction(() => !!fixture.finishFeedback);
    await page.evaluate(() => fixture.finishFeedback());
    await rail().getByText('页面交付 · ✓ 已提交', { exact: true }).waitFor();
    assert.ok(Math.abs(await rowTop() - before) < 12);
    await rail().getByText('页面交付 · ✓ 已提交', { exact: true }).waitFor({ state: 'detached' });
    await dock().waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.exitFrames), ['1fr', '0fr']);
    assert.ok(Math.abs(await rowTop() - before) < 12);
    const sent = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input));
    assert.deepEqual(sent.map(s => [s.projectId, s.items.length]).sort(), [['p1', 13], ['p2', 1]]);
    assert.equal(await rail().locator('.pill').innerText(), '32');
  });
  for (const change of ['revision', 'withdrawn', 'added', 'race']) {
    await setup({ inboxBatch: true, width: 1040 });
    await test(`${change} during submission retains the refused drafts while the other project submits`, async () => {
      await rail().getByRole('button', { name: '全选验收' }).click();
      await page.evaluate(change => {
        const t = fixture.project.tasks[0];
        if (change === 'revision') fixture.prune();
        if (change === 'withdrawn') t.phase = 'working';
        if (change === 'added') t.acceptance.push({ ...t.acceptance[0], id: 'new' });
        if (change === 'race') fixture.race = true;
      }, change);
      await dock().getByRole('button', { name: '提交 4 条' }).click();
      const alert = page.getByRole('alert').filter({ hasText: '未确认提交' });
      await alert.waitFor();
      const count = change === 'withdrawn' || change === 'added' ? 1 : 2;
      await dock().getByRole('button', { name: `提交 ${count} 条` }).waitFor();
      assert.equal(await page.evaluate(() => Object.keys(fixture.stored['panel.feedbackState'].p1.entries).length), 3);
      const projects = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input.projectId).sort());
      assert.deepEqual(projects, ['p1', 'p2']);
      if (change === 'race') { await page.waitForTimeout(3300); assert.equal(await alert.isVisible(), true); }
    });
  }
  await setup({ width: 1040 });
  await test('a pass note is optional, survives a failed write and appears in the passed history', async () => {
    const title = '调研 Orca v1.4.277 对 AgentBoat 的可用更新';
    const note = '按报告里的建议开始修改';
    await page.evaluate(title => {
      fixture.project.ref.name = 'AgentBoat（隔离夹具）';
      const task = fixture.project.tasks[0];
      task.title = title;
      task.goal = '核对 Orca 更新对 AgentBoat 的可用建议';
      task.progress = '已提交 Orca 更新调研报告';
      task.acceptance.splice(1);
      task.artifacts = [{ id: 'report', label: 'Orca 1.4.277 更新调研报告', version: 'v1', url: '/fixture/report.md' }];
      Object.assign(task.acceptance[0], { title: '核对 Orca 更新建议', artifactIds: ['report'],
        details: '从成果打开报告。确认它按优先级列出 Antigravity 技能与角色提示、保留原 Run 的恢复、清理设置和旧会话卡顿。可用 orca status --environment local --json 和 orca plugin list --environment local --json 复核 Windows 版本。预期报告明确标出 Mac、手机和本轮未实测的操作。' });
      fixture.emit();
    }, title);
    await row(title).waitFor();
    await project();
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await currentLayer().getByRole('button', { name: title, exact: true }).click();
    const card = currentLayer().getByRole('region', { name: '要你处理', exact: true });
    const pass = card.getByRole('button', { name: '通过', exact: true });
    const field = card.getByRole('textbox', { name: '通过留言（选填）' });
    const submit = dock().getByRole('button', { name: '提交 1 条' });
    await pass.waitFor();
    assert.equal(await field.count(), 0);
    await pass.click();
    assert.equal(await submit.isEnabled(), true);
    await field.fill(note);
    await card.getByRole('button', { name: '需要修改', exact: true }).click();
    assert.equal(await field.count(), 0);
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await card.getByRole('textbox', { name: '修改意见' }).inputValue(), '');
    await card.getByRole('button', { name: '丢弃', exact: true }).click();
    assert.equal(await submit.isEnabled(), true);
    assert.equal(await card.getByRole('textbox', { name: '丢弃原因（选填）' }).inputValue(), '');
    await pass.click();
    assert.equal(await field.inputValue(), '');
    await field.fill(note);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback').length), 0);
    await page.evaluate(() => { fixture.failFeedback = true; });
    await submit.click();
    await page.getByRole('alert').filter({ hasText: '回执连接中断' }).waitFor();
    assert.equal(await field.inputValue(), note);
    assert.equal(await pass.getAttribute('aria-pressed'), 'true');
    await retrySubmission().click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    await currentLayer().getByRole('button', { name: '反馈', exact: true }).click();
    await currentLayer().getByText(/核对 Orca 更新建议.*已通过/).waitFor();
    await currentLayer().getByText(`通过留言：${note}`, { exact: true }).waitFor();
    const receipt = await page.evaluate(() => ({
      submissions: fixture.calls.filter(c => c.name === 'project.feedback').map(c => c.input),
      receipts: fixture.project.requests,
      acceptance: fixture.project.tasks[0].acceptance[0],
      deliveries: fixture.project.deliveries.length,
    }));
    assert.equal(receipt.submissions.length, 2);
    assert.deepEqual(receipt.submissions[0], receipt.submissions[1]);
    assert.deepEqual(receipt.submissions[0].items.map(i => [i.itemId, i.result, i.note]), [['a1', 'passed', note]]);
    assert.deepEqual(receipt.receipts.map(r => r.id), [receipt.submissions[0].requestId]);
    assert.equal(receipt.deliveries, 1);
    assert.equal(receipt.acceptance.status, 'passed');
    assert.deepEqual(receipt.acceptance.history.map(h => [h.result, h.note]), [['passed', note]]);
  });
  await setup({ width: 1040, inboxBatch: true, blocked: true });
  await test('blocked, decision, and acceptance share one strict-JSON batch, support discards/follow-ups, and record history', async () => {
    await row('等待补建').click();
    await currentLayer().getByRole('textbox', { name: '受阻备注' }).fill('补建完成');
    const body = await openReview();
    await body.getByRole('button', { name: '丢弃', exact: true }).first().click();
    await body.getByRole('textbox', { name: '丢弃原因（选填）' }).fill('改用新版');
    await body.getByRole('button', { name: '通过', exact: true }).last().click();
    await row('设计决定').click();
    await currentLayer().getByRole('radio', { name: '其他', exact: true }).check();
    await dock().getByRole('button', { name: '提交 4 条' }).waitFor();
    assert.equal(await dock().getByRole('button', { name: '提交 4 条' }).isDisabled(), true);
    await currentLayer().getByRole('textbox', { name: '你的决定' }).fill('自定义方案');
    await currentLayer().getByRole('textbox', { name: '补充说明（选填）' }).fill('保留现有配色');
    await dock().getByRole('button', { name: '提交 4 条' }).click();
    await page.getByRole('status').filter({ hasText: '已提交 4 条' }).waitFor();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });
    await row('等待补建').getByText(/已答复，等项目处理/).waitFor();
    const sent = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.feedback'));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].input.items.map(i => [i.kind, i.result ?? '', i.answer ?? '', i.note ?? '']), [
      ['blocked', '', '', '补建完成'],
      ['acceptance', 'discarded', '', '改用新版'],
      ['acceptance', 'passed', '', ''],
      ['decision', '', '自定义方案', '保留现有配色'],
    ]);
    await row('等待补建').click();
    await currentLayer().getByRole('button', { name: '丢弃', exact: true }).click();
    await currentLayer().getByRole('button', { name: '提交', exact: true }).click();
    await row('等待补建').waitFor({ state: 'hidden' });
    await project();
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await currentLayer().getByRole('button', { name: '页面交付', exact: true }).click();
    await currentLayer().getByRole('button', { name: '反馈', exact: true }).click();
    await currentLayer().getByText(/成果 a1.*已丢弃.*主人.*改用新版/).waitFor();
  });
  await setup();
  await test('expanded narrow row follows the same task into the wide detail', async () => {
    const body = await openReview();
    await body.getByRole('button', { name: '需要修改', exact: true }).first().click();
    await body.getByRole('textbox', { name: '修改意见' }).fill('调整布局');
    await page.setViewportSize({ width: 1040, height: 900 });
    const editor = currentLayer().getByRole('textbox', { name: '修改意见' });
    await editor.waitFor();
    assert.equal(await editor.inputValue(), '调整布局');
    await page.setViewportSize({ width: 400, height: 900 });
    await editor.waitFor();
    assert.equal(await editor.inputValue(), '调整布局');
  });
  await setup({ width: 1040 });
  await test('project tabs show each task\'s latest artifact, support keyboard tabs and narrow layout', async () => {
    await page.evaluate(() => {
      const t = fixture.project.tasks[0];
      const artifact = (id, version, registeredAt) => ({ id, label: '原稿', version, registeredAt, url: '/example/' + id });
      t.artifacts = [artifact('old', 'v9', '2025-01-01'), artifact('new', '原稿', '2025-03-01')];
      fixture.project.tasks.push({ ...t, id: 'second', title: '插画', acceptance: [], artifacts: [
        artifact('other', 'v2', '2025-02-01'), { ...t.artifacts[1], id: 'copy', label: '交付图', registeredAt: '2025-02-20' }
      ] });
    });
    await project();
    assert.deepEqual(await currentLayer().getByRole('tab').evaluateAll(tabs => tabs.map(t => t.firstChild.textContent)), ['待处理', '任务', '成果']);
    const tasksTab = currentLayer().getByRole('tab', { name: '任务', exact: true });
    await tasksTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await currentLayer().getByRole('tab', { name: '成果', exact: true }).getAttribute('aria-selected'), 'true');
    const panel = currentLayer().getByRole('tabpanel');
    const titles = () => panel.locator('.item').evaluateAll(nodes => nodes.map(n => n.getAttribute('aria-label')));
    assert.deepEqual(await titles(), ['原稿', '交付图 · 原稿']);
    assert.match(await panel.innerText(), /页面交付 · 登记/);
    assert.match(await panel.innerText(), /插画 · 登记/);
    const entry = panel.getByRole('button', { name: '原稿', exact: true });
    const expire = panel.locator('.card').filter({ has: page.getByRole('button', { name: '原稿', exact: true }) }).getByRole('button', { name: '标为过期', exact: true });
    assert.equal(await entry.locator('.artifact-kind').textContent(), '文件');
    assert.equal(await entry.evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: innerWidth - 1, clientY: innerHeight - 1 }))), false);
    const menu = page.getByRole('menu', { name: '成果操作' }), viewport = page.viewportSize();
    const bounds = await menu.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
    await menu.getByRole('menuitem', { name: '打开所在文件夹' }).click();
    await page.locator('#panel[aria-busy="false"]').waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifactFolder').map(c => c.input)),
      [{ projectId: 'p1', taskId: 't1', artifactId: 'new' }]);
    await rightClickArtifact(entry);
    await menu.waitFor();
    assert.ok(await panel.evaluate(el => {
      el.style.minHeight = '100vh';
      const layer = el.closest('.layer'), before = layer.scrollTop;
      layer.scrollTop = layer.scrollHeight;
      return layer.scrollTop > before;
    }));
    await menu.waitFor({ state: 'detached' });
    await panel.evaluate(el => { el.style.minHeight = ''; });
    await entry.click();
    assert.equal(await panel.getByRole('button', { name: /旧版本/ }).count(), 0);
    await expire.click();
    await panel.getByRole('button', { name: '取消' }).click();
    assert.deepEqual(await titles(), ['原稿', '交付图 · 原稿']);
    await expire.click();
    await panel.getByRole('button', { name: '确认标为过期' }).click();
    await entry.waitFor({ state: 'detached' });
    assert.deepEqual(await titles(), ['交付图 · 原稿']);
    await page.setViewportSize({ width: 400, height: 900 });
    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await currentLayer().getByRole('button', { name: '页面交付', exact: true }).click();
    assert.equal(await currentLayer().getByRole('button', { name: '成果', exact: true }).count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').map(c => c.input)), [
      { projectId: 'p1', taskId: 't1', artifactId: 'new' }
    ]);
  });
  await test('local and shared artifact clicks launch directly without opening a preview', async () => {
    await setup({ width: 1040, delegatedFeedback: true });
    const ids = ['report.md', 'page.html', 'report.pdf', 'notes.txt', 'audio.mp3', 'clip.mp4', 'website'];
    await page.evaluate(ids => {
      const local = fixture.project.tasks[0], remote = fixture.links.peers[0].report.projects[0].feedback.tasks[0];
      for (const task of [local, remote]) {
        task.artifacts = ids.map(id => ({ id, label: id, version: 'v1',
          url: id === 'website' ? 'https://example.org/' : task === local ? '/example/' + id : '' }));
        task.acceptance[0].artifactIds = ids;
      }
      fixture.emit();
    }, ids);
    const expected = [];
    for (const remote of [false, true]) {
      const body = await openReview(remote ? '对方页面交付' : '页面交付');
      for (const artifactId of ids) {
        await body.getByRole('button', { name: '打开成果 · ' + artifactId + ' · v1', exact: true }).click();
        expected.push({ projectId: 'p1', taskId: 't1', artifactId, ...(remote && { connectionId: 'up' }) });
        assert.equal(await page.locator('dialog.artifact-preview').count(), 0);
      }
    }
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').map(c => c.input)), expected);
  });
  await setup({ width: 1040, inboxBatch: true, artifacts: true });
  await test('artifact actions use the owning project, report failures, and fit narrow layout', async () => {
    await openReview('页面交付');
    const body = await openReview('移动端交付');
    const calls = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').map(c => c.input));
    const expected = artifactId => ({ projectId: 'p2', taskId: 't2', artifactId });
    const entry = body.getByRole('button', { name: '打开成果 · 设计文档 · v1', exact: true });
    const htmlEntry = body.getByRole('button', { name: '打开成果 · 样稿 v9', exact: true });
    const webEntry = body.getByRole('button', { name: '打开成果 · 网页预览 · v1', exact: true });
    assert.deepEqual(await body.locator('.artifact-kind').allTextContents(), ['文档', '网页', '网页']);
    const menu = page.getByRole('menu', { name: '成果操作' });
    assert.match(await entry.getAttribute('title'), /右键打开所在文件夹/);
    await rightClickArtifact(entry);
    await menu.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await entry.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifactFolder').map(c => c.input)), [expected('md')]);
    await webEntry.click({ button: 'right' });
    assert.equal(await menu.getByRole('menuitem', { name: '打开成果' }).count(), 1);
    await menu.getByRole('menuitem', { name: '在系统浏览器打开' }).click();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'shell.openExternal').map(c => c.input)), ['https://example.com/preview']);
    await webEntry.click();
    assert.equal(await page.locator('dialog').count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'shell.openExternal').map(c => c.input)), ['https://example.com/preview']);
    await body.getByRole('button', { name: '需要修改', exact: true }).click();
    const note = body.getByRole('textbox', { name: '修改意见' });
    await note.fill('保持当前卡片草稿');
    await entry.click();
    assert.equal(await page.locator('dialog.artifact-preview').count(), 0);
    assert.deepEqual(await calls(), ['web', 'md'].map(expected));
    assert.equal(await note.inputValue(), '保持当前卡片草稿');
    await page.evaluate(() => { fixture.artifactError = '成果文件不存在或无法访问'; });
    await htmlEntry.click();
    const error = page.getByRole('alert').filter({ hasText: '打不开「样稿 v9」：成果文件不存在或无法访问' });
    await error.waitFor();
    assert.deepEqual(await calls(), ['web', 'md', 'html'].map(expected));
    await page.evaluate(() => { delete fixture.artifactError; });
    await error.getByRole('button', { name: '重试' }).click();
    await error.waitFor({ state: 'detached' });
    await body.getByRole('button', { name: '任务详情', exact: true }).click();
    const detail = currentLayer();
    await detail.getByRole('button', { name: '成果', exact: true }).click();
    await detail.getByRole('button', { name: '打开成果 · 样稿 v9', exact: true }).click();
    const taskEntry = detail.getByRole('button', { name: '设计文档 · v1', exact: true });
    assert.equal(await taskEntry.locator('.artifact-kind').textContent(), '文档');
    await rightClickArtifact(taskEntry);
    await activeHeader().getByRole('heading', { name: '移动端交付', exact: true }).click();
    await menu.waitFor({ state: 'detached' });
    await rightClickArtifact(taskEntry);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('dialog.artifact-preview').count(), 0);
    assert.deepEqual(await calls(), ['web', 'md', 'html', 'html', 'html', 'md'].map(expected));
    await page.setViewportSize({ width: 400, height: 900 });
    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
  });
  await setup({ manyProjects: true, idleProjects: true });
  await test('nested navigation restores tab, scroll, focus and open folds and hides covered content', async () => {
    await page.getByRole('button', { name: /^还没有任务的项目/ }).click();
    await page.locator('[data-workspace=down] .wsr-h').click();
    const homeLayer = page.locator('.home-layer');
    await homeLayer.evaluate(e => { e.scrollTop = 94; });
    await page.locator('[data-project=p1] .pcard-h').click();
    const scroll = await homeLayer.evaluate(e => e.scrollTop);
    await currentLayer().getByRole('tab', { name: '任务', exact: true }).click();
    await currentLayer().getByRole('button', { name: '页面交付', exact: true }).click();
    await page.locator('.top').getByRole('heading', { name: '页面交付' }).waitFor();
    assert.equal(await activeHeader().getByRole('button', { name: '返回「示例项目」' }).count(), 1);
    assert.equal(await page.locator('.covered .xp.open .pcard').first().evaluate(e => getComputedStyle(e).visibility), 'hidden');
    assert.equal(await currentLayer().locator('section').first().getAttribute('aria-label'), '要你处理');
    for (const name of ['成果', '来源消息', '记录']) assert.equal(await currentLayer().getByRole('button', { name, exact: true }).count(), 0);
    assert.equal(await currentLayer().getByRole('button', { name: '目标' }).getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Alt+ArrowLeft');
    assert.equal(await currentLayer().getByRole('tab', { name: '任务', exact: true }).getAttribute('aria-selected'), 'true');
    await back();
    assert.equal(await page.getByRole('button', { name: /^还没有任务的项目/ }).getAttribute('aria-expanded'), 'true');
    assert.equal(await homeLayer.evaluate(e => e.scrollTop), scroll);
    assert.equal(await page.locator('[data-project=p1] .pcard-h').evaluate(e => e === document.activeElement), true);
  });
  await setup({ width: 1040, inboxBatch: true, twoWaitingAgents: true });
  await test('wide inbox switches rows by keyboard; detail is shared by projects and settings', async () => {
    const body = await openReview();
    await page.locator('.pane-top h2').filter({ hasText: '页面交付' }).waitFor();
    assert.equal(await row('页面交付').getAttribute('aria-expanded'), 'true');
    assert.equal(await body.getByRole('button', { name: '任务详情', exact: true }).count(), 1);
    const previous = rail().getByRole('button', { name: '设计决定', exact: true });
    await previous.focus(); await page.keyboard.press('ArrowDown');
    assert.equal(await row('页面交付').evaluate(e => e === document.activeElement), true);
    await page.keyboard.press('ArrowUp');
    await page.locator('.pane-top h2').filter({ hasText: '设计决定' }).waitFor();
    assert.equal(await previous.evaluate(e => e === document.activeElement), true);
    await back();
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '分工', exact: true }).waitFor();
    assert.equal(await rail().isVisible(), true);
    assert.equal(await page.getByRole('button', { name: '关闭，回到组织' }).count(), 1);
    await page.setViewportSize({ width: 400, height: 900 });
    await page.locator('.top').getByRole('heading', { name: '项目设置' }).waitFor();
    assert.equal(await rail().isVisible(), false);
    await page.setViewportSize({ width: 1040, height: 900 });
    await page.locator('.wide-pane .pane-top').getByRole('heading', { name: '项目设置' }).waitFor();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '隐藏的项目', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '返回「组织」', exact: true }).count(), 1);
    assert.equal(await rail().isVisible(), true);
  });
  await setup({ width: 1040, longInbox: true });
  await test('wide detail remains in view at the bottom while the rail shares the home scroll', async () => {
    await row('页面交付').scrollIntoViewIfNeeded();
    const layer = page.locator('.home-layer');
    const old = await layer.evaluate(e => e.scrollTop);
    assert.ok(old > 0);
    await row('页面交付').click();
    await currentLayer().getByRole('button', { name: '任务详情' }).waitFor();
    assert.equal(await layer.evaluate(e => e.scrollTop), old);
    assert.equal(await rail().evaluate(e => e.scrollHeight <= e.clientHeight + 1), true);
    const pane = await page.locator('.wide-pane').boundingBox();
    const top = await page.locator('.top').boundingBox();
    assert.ok(pane.y >= top.y + top.height && pane.y + pane.height <= 900);
    assert.equal(await currentLayer().evaluate(e => e.scrollHeight > e.clientHeight), true);
    await back();
    assert.equal(await layer.evaluate(e => e.scrollTop), old);
    assert.equal(await row('页面交付').evaluate(e => e === document.activeElement), true);
  });
  await setup({ twoWaitingAgents: true });
  await test('agent row and one-click actions use the exact terminal or workspace', async () => {
    await rail().getByRole('button', { name: '去回答', exact: true }).first().click();
    await page.getByRole('status').filter({ hasText: '已打开会话' }).waitFor();
    await row('等待设计决定').click();
    await page.getByRole('status').filter({ hasText: '已打开工作区' }).waitFor();
    assert.equal(await rail().locator('.irow.open').count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.hostCalls), [
      { method: 'terminal.focus', terminalId: 'term-need' }, { method: 'workspace.open', workspaceId: 'identity:chat-workspace' }
    ]);
  });
  await setup({ width: 320, versionLabel: '版本 v1.2.34' });
  await test('settings version and compact shortcuts fit 320 and unsaved forms return immediately with continue editing', async () => {
    for (const [label, start, end] of [['刷新', 'M3 12a9 9', 'M8 16H3v5'], ['设置', 'M9.671 4.136', 'M15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0Z']]) {
      const button = page.locator('.top').getByRole('button', { name: label, exact: true });
      assert.equal(await button.getAttribute('title'), label);
      assert.equal(await button.getAttribute('aria-label'), label);
      const svg = button.locator('svg');
      const graphic = await svg.locator('path').getAttribute('d');
      assert.ok(graphic.startsWith(start) && graphic.endsWith(end));
      assert.equal(await svg.getAttribute('stroke-width'), '2');
      assert.equal((await svg.boundingBox()).width, 14);
    }
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const version = currentLayer().getByText('版本 v1.2.34', { exact: true });
    await (await version.elementHandle()).waitForElementState('stable');
    const vBox = await version.boundingBox();
    assert.ok(vBox.x >= 0 && vBox.x + vBox.width <= 320 && vBox.y >= 0 && vBox.y + vBox.height <= page.viewportSize().height);
    for (const name of ['当前设备', '隐藏的项目']) await currentLayer().getByRole('heading', { name, exact: true }).waitFor();
    for (const name of ['管理主 agent', '添加连接', '邀请或加入']) await currentLayer().getByRole('button', { name, exact: true }).waitFor();
    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await currentLayer().getByRole('button', { name: '工作间 free', exact: true }).click();
    await currentLayer().getByRole('radio', { name: '上级' }).check();
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
    assert.equal(await currentLayer().getByRole('radio', { name: '上级' }).isChecked(), true);
    await page.keyboard.press('Escape');
    await currentLayer().getByRole('button', { name: '工作间 free' }).waitFor();
    await page.getByRole('button', { name: '继续编辑' }).click();
    assert.equal(await currentLayer().getByRole('radio', { name: '上级' }).isChecked(), true);
  });
  await setup({ width: 1040, inboxBatch: true });
  await test('inbox shows read-only overview details while loading and ignores an older selection', async () => {
    await page.evaluate(() => { fixture.delayProject = 'p1'; });
    await row('页面交付').click();
    await currentLayer().getByText('成果 a1', { exact: true }).waitFor();
    assert.equal(await currentLayer().getByRole('button').count(), 0);
    assert.ok(await currentLayer().getByRole('status').isVisible());
    await row('移动端交付').click();
    await currentLayer().getByText('成果 b1', { exact: true }).waitFor();
    await page.evaluate(() => fixture.finishRead());
    assert.equal(await page.locator('.pane-top h2').innerText(), '移动端交付');
    assert.equal(await currentLayer().getByText('成果 a1', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.read').length), 0);
    await back(); await page.evaluate(() => { fixture.failRead = 'p1'; });
    await page.locator('[data-project=p1] .pcard-h').click();
    await currentLayer().getByRole('alert').getByText('模拟读取错误').waitFor();
    await currentLayer().getByRole('button', { name: '重试' }).click();
    await currentLayer().getByRole('tab', { name: '待处理' }).waitFor();
  });
  for (const age of [1, 31]) {
    await setup({ stored: { 'panel.home': { at: Date.now() - age * 60000, pages: [{ kind: 'home' }, { kind: 'project', projectId: 'p1' }], tabs: {p1: 'tasks'} } } });
    await test(`reopen after ${age} minutes uses the recent page only`, async () => {
      if (age === 1) await currentLayer().getByRole('tab', { name: '任务', selected: true }).waitFor();
      else await page.getByRole('heading', { name: '组织', exact: true }).waitFor();
    });
  }
  await setup({ projectLead: true });
  await test('project main session opens once and project settings retain switch and cancel', async () => {
    await project();
    await currentLayer().getByText('Claude · 当前设计会话 · 在线 · 备用正在启动', { exact: true }).waitFor();
    await currentLayer().getByRole('button', { name: '打开会话', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '点一下主会话的标签' }).waitFor();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    await currentLayer().getByText('当前主会话', { exact: true }).waitFor();
    await currentLayer().getByRole('button', { name: '换成它', exact: true }).first().click();
    await currentLayer().getByText(/正在等 编码会话/).waitFor();
    await currentLayer().getByRole('button', { name: '取消', exact: true }).click();
    await currentLayer().getByText(/正在等 编码会话/).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openMain').length), 1);
  });
  await setup({ projectUnbound: true });
  await test('unbound project keeps create and bind only in the header and defaults to tasks', async () => {
    await page.getByRole('button', { name: /^还没有任务的项目/ }).click();
    await project();
    await currentLayer().getByRole('tab', { name: '任务', selected: true }).waitFor();
    assert.equal(await currentLayer().getByRole('button', { name: '新建主会话', exact: true }).count(), 1);
    assert.equal(await currentLayer().getByRole('button', { name: '绑定已有会话', exact: true }).count(), 1);
    await currentLayer().getByRole('button', { name: '绑定已有会话', exact: true }).first().click();
    await currentLayer().getByRole('heading', { name: '在线会话', exact: true }).waitFor();
  });
  await test('unavailable saved roles require an explicit replacement from the workspace catalog', async () => {
    await setup({ availableAgents: [{ id: 'antigravity', name: 'Antigravity', default: true }] });
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    const layer = currentLayer(), save = layer.getByRole('button', { name: '保存', exact: true });
    assert.equal(await layer.getByLabel('新会话代理', { exact: true }).inputValue(), '');
    assert.equal(await layer.getByLabel('备用代理', { exact: true }).inputValue(), 'antigravity');
    assert.equal(await layer.getByRole('button', { name: '新开一个主会话', exact: true }).isDisabled(), true);
    assert.equal(await save.isDisabled(), true);
    for (const label of ['设计', '代码', '审查']) {
      const picker = layer.getByLabel(label, { exact: true });
      assert.equal(await picker.inputValue(), '');
      await picker.selectOption('antigravity');
    }
    await save.click();
    await page.waitForFunction(() => fixture.project.roles.review === 'antigravity');
    assert.deepEqual(await page.evaluate(() => fixture.project.roles), { design: 'antigravity', code: 'antigravity', review: 'antigravity' });
  });
  await test('project lead preferences save only the chosen agents', async () => {
    await setup({ projectLead: true });
    await page.evaluate(() => { fixture.project.leadAgents = { primary: { agent: 'codex' }, backup: { agent: 'antigravity' } }; });
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    const layer = currentLayer(), primary = layer.getByLabel('默认主用', { exact: true }), backup = layer.getByLabel('备用代理', { exact: true });
    assert.equal(await primary.inputValue(), 'codex');
    assert.equal(await backup.inputValue(), 'antigravity');
    const save = layer.getByRole('button', { name: '保存主会话设置', exact: true });
    await primary.selectOption('antigravity');
    assert.equal(await save.isDisabled(), true);
    await backup.selectOption('codex');
    await save.click();
    await page.waitForFunction(() => fixture.project.leadAgents?.primary.agent === 'antigravity');
    assert.deepEqual(await page.evaluate(() => fixture.calls.find(c => c.name === 'project.settings').input.leadAgents),
      { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } });
  });
  await test('an offline primary lets its acting backup become primary and keeps the Run', async () => {
    await setup({ projectLead: true, projectBackupRecovery: true });
    await project();
    await currentLayer().getByText(/备用 Antigravity · 处理中 · 当前备用负责/).waitFor();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    const layer = currentLayer(), promote = layer.getByRole('button', { name: '将当前代管备用转正为主会话', exact: true });
    await layer.getByText(/备用 Antigravity · 处理中 · 当前备用负责/).waitFor();
    const backup = layer.getByLabel('备用代理', { exact: true }), save = layer.getByRole('button', { name: '保存主会话设置', exact: true });
    await backup.waitFor();
    assert.equal(await promote.count(), 0);
    await page.evaluate(() => { fixture.project.activeSession.online = 'offline'; fixture.emit(); });
    await promote.waitFor();
    await layer.getByLabel('默认主用', { exact: true }).selectOption('antigravity');
    await backup.selectOption('codex');
    await save.click();
    await page.waitForFunction(() => fixture.project.leadAgents?.backup.agent === 'codex');
    assert.equal(await page.evaluate(() => fixture.project.backup.phase), 'active');
    const runId = await page.evaluate(() => fixture.project.runId);
    await page.evaluate(() => { fixture.delayProjectSwitch = true; });
    await promote.click();
    await page.waitForFunction(() => !!fixture.finishProjectSwitch);
    assert.equal(await promote.isDisabled(), true);
    await page.evaluate(() => fixture.finishProjectSwitch());
    await promote.waitFor({ state: 'hidden' });
    await layer.getByText(/Antigravity · 代管会话 · 在线/).waitFor();
    assert.equal(await page.evaluate(() => fixture.project.runId), runId);
    assert.equal(await page.evaluate(() => fixture.calls.find(c => c.name === 'project.lead' && c.input.mode).input.mode), 'promote');
  });
  await test('legacy Codex lead shows its inherited backup without blocking primary preferences', async () => {
    await setup({ legacyCodexLead: true });
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    const layer = currentLayer(), primary = layer.getByLabel('默认主用', { exact: true }), backup = layer.getByLabel('备用代理', { exact: true });
    const save = layer.getByRole('button', { name: '保存主会话设置', exact: true });
    assert.equal(await primary.inputValue(), 'antigravity');
    assert.equal(await backup.inputValue(), 'antigravity');
    assert.equal(await layer.getByText('主用与备用需要选择不同的代理', { exact: true }).count(), 0);
    await primary.selectOption('claude');
    await backup.selectOption('codex');
    assert.equal(await save.isDisabled(), true);
    await backup.selectOption('antigravity');
    await save.click();
    await page.waitForFunction(() => fixture.project.leadAgents?.primary.agent === 'claude');
    assert.deepEqual(await page.evaluate(() => fixture.project.leadAgents), { primary: { agent: 'claude' } });
  });
  await test('waiting project can be cancelled or reopened immediately from the project page', async () => {
    await setup({ projectUnbound: true, clock: true, backupAgent: 'codex' });
    await page.getByRole('button', { name: /^还没有任务的项目/ }).click();
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    const layer = currentLayer(), cancel = layer.getByRole('button', { name: '取消', exact: true });
    for (const label of ['新会话代理', '设计', '代码', '审查']) {
      assert.deepEqual(await layer.getByLabel(label, { exact: true }).locator('option').allTextContents(), ['Claude', 'Codex', 'Antigravity']);
    }
    const create = () => layer.getByRole('button', { name: '新开一个主会话', exact: true }).click();
    const checkWaiting = async () => {
      await layer.getByText(/正在等 新的 codex 会话 接管，还剩 \d+ 分钟/i).waitFor();
      await layer.getByText('接管后会自动配一个 Codex 备用', { exact: true }).waitFor();
      assert.equal(await cancel.count(), 1);
      assert.equal(await layer.getByText(/还没有主会话/).count(), 0);
      assert.equal(await layer.getByRole('button', { name: /重开主会话|新开一个主会话/ }).count(), 1);
    };
    await create();
    await checkWaiting();
    await page.evaluate(() => { fixture.delayProject = 'p1'; });
    await back();
    await checkWaiting();
    await page.waitForFunction(() => !!fixture.finishRead);
    await page.evaluate(() => fixture.finishRead());
    await cancel.click();
    await layer.getByRole('button', { name: '新建主会话', exact: true }).waitFor();
    assert.equal(await layer.getByRole('button', { name: '绑定已有会话' }).first().isEnabled(), true);
    await layer.getByRole('button', { name: '新建主会话' }).first().click();
    await checkWaiting();
    await layer.getByRole('button', { name: '重开主会话' }).click();
    await checkWaiting();
    await page.evaluate(() => {
      delete fixture.project.takeover.backupAgent;
      fixture.project.takeover.expiresAt = new Date(Date.now() + 60000).toISOString();
      fixture.emit();
    });
    await layer.getByText(/接管后会自动配/).waitFor({ state: 'hidden' });
    await cancel.waitFor();
    await page.clock.fastForward(90000);
    await layer.getByRole('button', { name: '新建主会话', exact: true }).waitFor();
    await layer.getByRole('button', { name: '新建主会话' }).first().click();
    await checkWaiting();
  });
  await test('bound project displays backup startup through the opening phase', async () => {
    await setup({ projectLead: true });
    await project();
    const card = currentLayer().locator('.project-lead');
    await card.getByText(/备用正在启动/).waitFor();
    for (const phase of ['unavailable', 'opening']) {
      await home();
      await page.evaluate(phase => { fixture.project.backup = { agent: 'codex', phase }; }, phase);
      await project();
      await card.getByText(/主用 Claude.*备用正在启动/).waitFor();
      assert.equal(await card.getByText(/没有备用/).count(), 0);
    }
  });
  await setup();
  await test('workspace error after opening is visible and a removed workspace disables the action', async () => {
    await project();
    await page.evaluate(() => { fixture.openError = '无法打开'; fixture.workspaceTarget = { error: '这个项目当前没有工作区' }; });
    await currentLayer().getByRole('button', { name: '打开会话', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '无法打开' }).waitFor();
    assert.equal(await currentLayer().getByRole('button', { name: '打开会话', exact: true }).isDisabled(), true);
  });
  await setup({ width: 1040 });
  await test('reduced motion disables all motion while rows and pages still open', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openReview();
    assert.equal(await page.locator('#panel').evaluate(e => e.getAnimations({ subtree: true }).length), 0);
    await page.getByRole('button', { name: '任务详情', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '进展' }).waitFor();
    assert.equal(await page.locator('#panel').evaluate(e => e.getAnimations({ subtree: true }).length), 0);
  });
  await test('Run questions and worker reports never enter the owner inbox', async () => {
    await setup({ width: 400, ownerQuestion: true, ownerReport: true,
      stored: { 'panel.home': { at: Date.now(), pages: [{ kind: 'home' }, { kind: 'question', projectId: 'p1', id: 'msg_report' }] } } });
    const privateRows = page.locator('.irow').filter({ hasText: /请登录测试面板|页面已交付/ });
    assert.equal(await privateRows.count(), 0);
    assert.equal(await page.locator('.pane').count(), 0);
    const workspace = page.getByRole('button', { name: /我的工作间/ }).first();
    if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click();
    await page.getByRole('button', { name: /示例项目/ }).first().click();
    await page.locator('.pane .irow').filter({ hasText: '页面交付' }).waitFor();
    assert.equal(await privateRows.count(), 0);
    await page.setViewportSize({ width: 1160, height: 900 });
    assert.equal(await privateRows.count(), 0);
  });
  await test('工作间旧接管期间暂停切换，且没有重开备用操作', async () => {
    await setup({ width: 400 });
    await page.evaluate(() => { fixture.workspace.backup = { phase: 'returning', cycle: 'c', agent: 'codex' }; fixture.emit(); });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理主 agent', exact: true }).click();
    await currentLayer().getByText(/原接管正在处理/).waitFor();
    assert.equal(await currentLayer().getByRole('button', { name: '重新开备用' }).count(), 0);
    assert.equal(await currentLayer().getByRole('button', { name: '创建并绑定' }).count(), 0);
    await page.evaluate(() => { delete fixture.workspace.backup; fixture.emit(); });
    await currentLayer().getByText(/原接管正在处理/).waitFor({ state: 'detached' });
    await currentLayer().getByRole('button', { name: '更换' }).click();
  });
  await setup({ unbound: true, emptyBots: true, width: 300 });
  await test('main agent one-click set/replace, pending cancel/reselect, expiry/failure and new Claude/Codex', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理主 agent', exact: true }).click();
    assert.equal(await page.getByRole('checkbox').count(), 0);
    await currentLayer().getByRole('button', { name: '创建并绑定' }).waitFor();
    assert.equal(await page.getByLabel('切换方式', { exact: true }).count(), 1);
    await currentLayer().getByRole('tab', { name: '已有会话' }).click();
    assert.equal(await currentLayer().getByLabel('Bot', { exact: true }).count(), 0);
    await page.evaluate(() => { fixture.delaySwitch = true; });
    await page.getByRole('button', { name: '设为主 agent', exact: true }).nth(0).click();
    await page.getByText('等待接管绑定 · 甲会话，还剩 10 分钟', { exact: true }).waitFor();
    assert.equal(await currentLayer().getByRole('tab').count(), 0);
    assert.equal(await page.getByRole('button', { name: '刷新', exact: true }).count(), 1);
    assert.equal(await currentLayer().getByRole('button', { name: '设为主 agent' }).count(), 0);
    await page.evaluate(() => fixture.finishSwitch());
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '设为主 agent', exact: true }).nth(1).click();
    await page.getByText('等待接管绑定 · 乙会话，还剩 10 分钟', { exact: true }).waitFor();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).waitFor({ state: 'detached' });
    await currentLayer().getByRole('tab', { name: '新建会话' }).click();
    await page.getByRole('button', { name: '创建并绑定', exact: true }).click();
    await page.getByText('等待接管绑定 · 新的 claude 会话，还剩 10 分钟', { exact: true }).waitFor();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await page.getByLabel('Agent', { exact: true }).inputValue(), 'claude');
    await page.getByLabel('Agent', { exact: true }).selectOption('codex');
    await page.getByRole('button', { name: '创建并绑定', exact: true }).click();
    await page.getByText('等待接管绑定 · 新的 codex 会话，还剩 10 分钟', { exact: true }).waitFor();
    await page.evaluate(() => { fixture.workspace.takeover.error = '接管请求未能确认送达，请核对目标会话后重试'; fixture.workspace.takeover.state = 'uncertain'; fixture.emit(); });
    await page.getByRole('alert').filter({ hasText: '未能确认送达' }).waitFor();
    await page.evaluate(() => { fixture.workspace.takeover.expiresAt = new Date(Date.now() - 1).toISOString(); fixture.emit(); });
    await page.getByRole('alert').filter({ hasText: '对方没在有效期内完成绑定' }).waitFor();
    assert.equal(await page.locator('#panel').evaluate(e => e.scrollWidth <= e.clientWidth), true);
    const calls = await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.agent.switch'));
    assert.equal(calls.length, 7); assert.equal(calls[0].input.mode, 'existing'); assert.equal(calls[2].input.handle, 'session-1');
    assert.equal(calls[1].input.mode, 'cancel'); assert.equal(calls[4].input.agent, 'claude'); assert.equal(calls[6].input.agent, 'codex');
    // Bound state offers replace action ("换成它") instead of initial bind.
    await setup({ unbound: false, emptyBots: false, width: 300 });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '管理主 agent', exact: true }).click();
    await currentLayer().getByRole('button', { name: '更换' }).click();
    await currentLayer().getByRole('tab', { name: '已有会话' }).click();
    await page.getByRole('button', { name: '换成它', exact: true }).first().waitFor();
  });
  await setup();
  await test('home sections, shared counts, self once, direct peers only, relation wires, details-only red dot', async () => {
    assert.equal(await page.locator('.home>.inbox,.home>.organization').count(), 2);
    assert.equal(await page.locator('[data-workspace=self]').count(), 1);
    assert.equal(await page.locator('.inbox .pill').innerText(), '2');
    assert.equal(await page.locator('[data-workspace=self] .wsr-top .pill').count(), 0);
    assert.equal(await page.locator('[data-workspace=pending]').count(), 0);
    assert.equal(await page.locator('.org-up [data-workspace=up],.org-kids [data-workspace=down],.org-side [data-workspace=side]').count(), 3);
    assert.equal(await page.locator('[data-workspace=down] .flag').count(), 1);
    assert.equal(await page.locator('[data-workspace=off] .flag').count(), 0);
    assert.equal(await page.locator('.org-free [data-workspace=free]').count(), 1);
    assert.equal(await page.locator('.org-kids').evaluate(e => getComputedStyle(e.firstElementChild, '::before').borderLeftStyle), 'solid');
    assert.equal(await page.locator('.org-side').evaluate(e => getComputedStyle(e.firstElementChild, '::before').borderLeftStyle), 'dashed');
    await page.evaluate(() => {
      const report = fixture.links.peers.find(p => p.id === 'down').report; report.scope = 'summary'; delete report.mainAgent;
      for (const project of report.projects) { delete project.tasks; delete project.activity; }
      fixture.emit();
    });
    await page.waitForFunction(() => !document.querySelector('[data-workspace=down] .flag'));
  });
  await test('remote workspace shows connection and projects, readonly summary hides task details', async () => {
    await page.locator('[data-workspace=down] .wsr-h').click();
    const body = page.locator('[data-workspace=down] .wsr-b');
    assert.equal(await body.getByRole('heading').allTextContents().then(x => x.join(',')), '项目');
    assert.equal(await page.locator('[data-workspace=down]').getByText(/已连接/).count(), 1);
    assert.equal(await body.getByText('仅开放项目摘要', { exact: true }).count(), 1);
    assert.equal(await body.getByRole('button', { name: '派活', exact: true }).count(), 0);
    assert.equal(await body.getByText('主 agent', { exact: true }).count(), 0);
    await body.getByRole('button', { name: '开放的项目' }).click();
    assert.equal(await currentLayer().locator('input,textarea').count(), 0); assert.equal(await page.getByText('受阻任务', { exact: true }).count(), 0);
    await home();
  });
  await setup({ width: 1040 });
  await test('remote details reuse local main and project cards and show read-only live agents', async () => {
    const own = page.locator('[data-workspace=self] .wsr-b');
    const node = page.locator('[data-workspace=down]'), body = node.locator('.wsr-b');
    await node.locator('.wsr-h').click();
    const structure = target => target.locator('.lead, .pcard, .pcard-h, .pcard-b, .pcard-agent').evaluateAll(nodes => [...new Set(nodes.map(n => n.className))]);
    assert.deepEqual(await structure(body), await structure(own));
    await body.locator('.lead').getByText('Codex · 对方统筹会话 · 工作中 · 5 分钟前开始', { exact: true }).waitFor();
    await body.locator('.pcard .pcard-agent').getByText('Codex · 3 分钟前', { exact: true }).waitFor();
    for (const line of [body.locator('.lead'), body.locator('.pcard .pcard-agent').filter({ hasText: '工作中' }), own.locator('.pcard .pcard-agent').filter({ hasText: '工作中' })]) {
      assert.equal(await line.locator('.dot.work').evaluate(e => getComputedStyle(e).backgroundColor), 'rgb(237, 178, 0)');
      assert.equal(await line.getByText(/工作中/).evaluate(e => getComputedStyle(e).fontSize), '14px');
    }
    assert.equal(await body.getByText(/已完成/).count(), 0);
    assert.equal(await body.getByText('agent 未全部列出', { exact: true }).count(), 1);
    for (const name of ['全部 agent', '打开主会话', '设为主 agent', '外部连接', '主 agent']) {
      assert.equal(await body.getByRole('button', { name, exact: true }).count(), 0);
    }
    assert.equal(await body.getByText('外部连接', { exact: true }).count(), 0);
    await body.getByRole('button', { name: '开放的项目', exact: true }).click();
    await currentLayer().getByRole('button', { name: '受阻任务', exact: true }).waitFor();
    assert.deepEqual(await currentLayer().getByRole('tab').evaluateAll(tabs => tabs.map(t => t.firstChild.textContent)), ['待处理', '任务']);
    assert.equal(await page.getByRole('button', { name: '打开会话', exact: true }).count(), 0);
    assert.equal(await currentLayer().locator('input,textarea').count(), 0);
    await home();
  });
  const listener = { enabled: true, host: '100.110.72.103', port: 50815, publicUrl: 'http://100.110.72.103:50815',
    error: '无法监听 Tailscale 地址 100.110.72.103:50815（网卡未就绪，请检查 Tailscale 是否在线，就绪后将自动重试）' };
  await setup({ listener });
  await test('listener warning opens connection settings, updates on failure and clears after retry', async () => {
    const banner = page.locator('.note.danger').filter({ hasText: listener.error });
    await banner.getByText('去核对').click();
    await page.getByRole('alert').filter({ hasText: listener.error }).waitFor();
    await page.getByText('监听地址：100.110.72.103:50815', { exact: true }).waitFor();
    const retry = page.getByRole('button', { name: '重试监听', exact: true });
    await page.evaluate(() => { fixture.retryError = '端口 50815 已被占用（100.110.72.103:50815），请更换监听端口后重试'; });
    await retry.click();
    await page.getByRole('alert').filter({ hasText: '端口 50815 已被占用' }).waitFor();
    await page.evaluate(() => { fixture.retryError = ''; });
    await retry.click();
    await page.getByRole('status').filter({ hasText: '监听已恢复' }).waitFor();
    assert.equal(await retry.count(), 0);
    await home();
    assert.equal(await page.locator('.note.danger').filter({ hasText: '50815' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.links').map(c => c.input)),
      [{ operation: 'retry-listen' }, { operation: 'retry-listen' }]);
  });
  for (const publicUrl of [listener.publicUrl, 'https://office.example.com:8443']) {
    const detectedHost = '100.64.0.42';
    await setup({ listener: { ...listener, publicUrl, detectedHost, error: `监听地址不可用，检测到当前 Tailscale 地址已变为 ${detectedHost}` } });
    await test(`switching Tailscale IP updates only the old host in ${publicUrl}`, async () => {
      await page.locator('.note.danger').filter({ hasText: detectedHost }).click();
      await page.getByRole('button', { name: '高级', exact: true }).click();
      assert.equal(await page.getByLabel('监听 IP', { exact: true }).inputValue(), listener.host);
      await page.getByRole('button', { name: `改用 ${detectedHost}`, exact: true }).click();
      await page.getByRole('status').filter({ hasText: '监听地址已更新' }).waitFor();
      assert.equal(await page.getByLabel('监听 IP', { exact: true }).inputValue(), detectedHost);
      assert.equal(await page.getByLabel('访问地址', { exact: true }).inputValue(), publicUrl === listener.publicUrl ? 'http://100.64.0.42:50815' : publicUrl);
      assert.equal(await page.evaluate(() => fixture.links.listening), 'http://100.64.0.42:50815');
    });
  }
  await setup();
  await test('connection keeps advanced settings collapsed; invite copies and join needs only a code', async () => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '邀请或加入', exact: true }).click();
    const invite = page.getByRole('button', { name: '邀请', exact: true }), join = page.getByRole('button', { name: '加入', exact: true });
    const advanced = page.getByRole('button', { name: '高级', exact: true }).locator('..');
    assert.equal(await advanced.locator('.fold-h').getAttribute('aria-expanded'), 'false');
    for (const label of ['监听 IP', '端口', '访问地址', 'TLS', 'TLS 证书', 'TLS 私钥']) assert.equal(await advanced.getByLabel(label, { exact: true }).isVisible(), false);
    assert.equal(await join.isDisabled(), true);
    await page.evaluate(message => { fixture.inviteError = message; }, listener.error);
    await invite.click();
    await page.getByRole('alert').filter({ hasText: '无法监听' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '复制连接码' }).count(), 0);
    await page.evaluate(() => { fixture.inviteError = ''; fixture.calls.length = 0; });
    await invite.click();
    await page.getByRole('button', { name: '复制连接码', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已复制连接码' }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'AB1.fixture');
    assert.equal(await advanced.locator('.fold-h').getAttribute('aria-expanded'), 'false');
    await advanced.locator('.fold-h').click();
    assert.equal(await advanced.getByLabel('监听 IP', { exact: true }).inputValue(), '100.64.0.42');
    assert.equal(await advanced.getByLabel('端口', { exact: true }).inputValue(), '43123');
    await advanced.locator('.fold-h').evaluate(summary => {
      summary.click();
      const input = document.querySelector('[data-focus="对方的连接码"]');
      input.value = '  AB1.fixture  ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await join.click();
    await page.getByRole('status').filter({ hasText: '已加入工作间' }).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.links').map(c => c.input)), [
      { operation: 'invite' }, { operation: 'join', code: 'AB1.fixture' }
    ]);
    assert.equal(await advanced.locator('.fold-h').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#panel').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  });
  await setup();
  await test('disconnect removes only the selected workspace from the connection list', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const list = currentLayer();
    const disconnected = list.getByRole('button', { name: '工作间 down', exact: true });
    await disconnected.click();
    await page.getByRole('checkbox', { name: '确认断开', exact: true }).check();
    await page.getByRole('button', { name: '断开连接', exact: true }).click();
    await list.getByRole('button', { name: '工作间 side', exact: true }).waitFor();
    assert.equal(await disconnected.count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.links').map(c => c.input)), [{ operation: 'revoke', id: 'down' }]);
  });
  await setup({ width: 1040, delegatedFeedback: true, peerProjectPage: true });
  await test('peer project shares local tabs and inbox, respects read-only and offline reports, and submits delegated feedback', async () => {
    const tabs = () => currentLayer().getByRole('tab');
    const tab = name => currentLayer().getByRole('tab', { name, exact: true });
    await project();
    const tabStructure = () => tabs().evaluateAll(nodes => nodes.map(n => [n.className, n.firstChild.textContent]));
    const localTabs = await tabStructure();
    const leadStyle = await currentLayer().locator('.project-lead').getAttribute('class');
    await home();
    await review('对方页面交付 · 对方示例项目 · 工作间 up').waitFor();
    const up = page.locator('[data-workspace=up]');
    await up.locator('.wsr-h').click();
    await up.getByRole('button', { name: '对方示例项目', exact: true }).click();
    assert.deepEqual(await tabStructure(), localTabs);
    assert.equal(await currentLayer().locator('.project-lead').getAttribute('class'), leadStyle);
    assert.equal(await currentLayer().locator('.project-lead-actions').count(), 0);
    assert.deepEqual(await tabs().allTextContents(), ['待处理4', '任务3', '成果2']);
    await tab('成果').click();
    const artifacts = currentLayer().getByRole('tabpanel');
    assert.equal(await artifacts.getByText('设计原稿 · v1', { exact: true }).count(), 1);
    assert.equal(await artifacts.getByRole('button', { name: /旧版本|标为过期/ }).count(), 0);
    const remoteFile = artifacts.getByRole('button', { name: '设计原稿 · v1' });
    await remoteFile.click();
    assert.equal(await page.locator('dialog.artifact-preview').count(), 0);
    assert.deepEqual(await page.evaluate(() => fixture.calls.find(c => c.name === 'project.openArtifact')?.input),
      { connectionId: 'up', projectId: 'p1', taskId: 't1', artifactId: 'local' });
    const preview = async () => {
      await page.locator('#panel[aria-busy="false"]').waitFor();
      await remoteFile.evaluate(button => {
        button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 32, clientY: 32 }));
        const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent === '预览或保存共享文件');
        if (!item || !Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.textContent === '打开成果')) throw Error('共享成果缺少菜单入口');
        item.click();
      });
    };
    const openFile = async (name, type, data) => {
      await page.evaluate(f => { fixture.peerFile = f; }, { name, type, data });
      await preview();
      return page.getByRole('dialog', { name: '设计原稿 · v1' });
    };
    await page.evaluate(() => { fixture.delayArtifact = true; });
    const image = await openFile('design.png', 'image/png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a82kAAAAASUVORK5CYII=');
    await image.getByRole('status').filter({ hasText: '分块传输 1.2/3.1 MB' }).waitFor();
    await page.evaluate(() => { fixture.peerFile.method = 'chunks'; fixture.delayArtifact = false; fixture.finishArtifact(); });
    await image.getByRole('img').waitFor();
    assert.equal(await image.locator('[role=status]').textContent(), '');
    await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth === 1);
    await image.getByRole('button', { name: '关闭' }).click();
    const svg = await openFile('design.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><circle r="2"/></svg>').toString('base64'));
    await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth === 4);
    assert.equal(await svg.locator('svg, iframe, object').count(), 0);
    await svg.getByRole('button', { name: '关闭' }).click();
    const markdown = '# 设计说明\n<em>原文</em>';
    const doc = await openFile('design.md', 'text/markdown', Buffer.from(markdown).toString('base64'));
    await doc.locator('pre').waitFor();
    assert.equal(await doc.locator('[role=status]').textContent(), '');
    assert.equal(await doc.locator('pre').textContent(), markdown);
    assert.equal(await doc.locator('em').count(), 0);
    await doc.getByRole('button', { name: '关闭' }).click();
    const html = '<h1>文档</h1>', source = Buffer.from(html).toString('base64');
    const download = await openFile('design.html', 'application/octet-stream', source);
    await download.getByRole('button', { name: '保存到本机' }).waitFor();
    assert.equal(await download.locator('[role=status]').textContent(), '');
    await download.getByRole('button', { name: '保存到本机' }).click();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'files.saveAs').at(-1).input), { suggestedName: 'design.html', data: html });
    assert.equal(await download.locator('iframe, object, embed, pre, img, canvas, h1').count(), 0);
    await download.getByRole('button', { name: '关闭' }).click();
    const pdfData = await fs.readFile(new URL('./panel-jpeg2000-fixture.pdf', import.meta.url));
    const pdf = await openFile('design.pdf', 'application/pdf', pdfData.toString('base64'));
    // A missing decoder can still produce a full-size white canvas.
    await page.waitForFunction(() => {
      const pixel = document.querySelector('dialog canvas')?.getContext('2d').getImageData(30, 30, 1, 1).data;
      return pixel && pixel[0] === 31 && pixel[1] === 211 && pixel[2] === 94;
    });
    await pdf.getByRole('button', { name: '关闭' }).click();
    await page.evaluate(() => { fixture.artifactError = '对方离线，暂时无法获取成果'; });
    await preview();
    const offline = page.getByRole('dialog');
    await offline.getByRole('status').filter({ hasText: '对方离线' }).waitFor();
    assert.equal(await offline.getByRole('alert').count(), 0);
    await page.evaluate(() => { delete fixture.artifactError; });
    await offline.getByRole('button', { name: '重试' }).click();
    await page.getByRole('dialog').locator('canvas').waitFor();
    await page.getByRole('button', { name: '关闭', exact: true }).last().click();
    await artifacts.getByRole('button', { name: '网页预览 · v1' }).click();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').at(-1).input.artifactId), 'web');
    await currentLayer().getByText('来自「工作间 up」，可代为处理').waitFor();
    await tab('任务').click();
    assert.deepEqual(await currentLayer().locator('.item .body .any').allTextContents(), ['待验收', '待决定', '待验收']);
    assert.doesNotMatch(await currentLayer().innerText(), /ready|working/);
    await tab('待处理').click();
    const check = currentLayer().getByRole('checkbox', { name: /选择验收 · 对方页面交付/ });
    await page.evaluate(() => {
      const peer = fixture.links.peers[0];
      fixture.originalFeedback = peer.report.projects[0].feedback;
      delete peer.report.projects[0].feedback;
      fixture.emit();
    });
    await currentLayer().getByText('对方未开放代为处理').waitFor();
    assert.equal(await check.isDisabled(), true);
    assert.equal(await currentLayer().getByRole('button', { name: '全选验收' }).count(), 0);
    assert.equal(await review('对方页面交付').count(), 0);
    await currentLayer().getByRole('button', { name: '对方页面交付', exact: true }).click();
    await currentLayer().locator('.irow.open .irow-b').getByText('成果 remote-a').waitFor();
    await page.evaluate(() => { fixture.links.peers[0].report.feedbackTruncated = true; fixture.emit(); });
    await currentLayer().getByText(/超过同步上限/).waitFor();
    await page.evaluate(() => {
      const peer = fixture.links.peers[0];
      delete peer.report.feedbackTruncated;
      peer.report.projects[0].feedback = fixture.originalFeedback;
      fixture.emit();
    });
    await currentLayer().getByRole('button', { name: '全选验收' }).click();
    assert.equal(await check.isChecked(), true);
    await currentLayer().getByRole('button', { name: '对方页面交付', exact: true }).click();
    await currentLayer().getByRole('button', { name: '丢弃', exact: true }).click();
    await currentLayer().getByRole('textbox', { name:'丢弃原因（选填）' }).fill('已换新版');
    await page.evaluate(() => {
      const peer = fixture.links.peers[0]; fixture.connectedReport = peer.report;
      peer.offlineFeedback = peer.report.projects.map(({ id, name, feedback }) => ({ id, name, feedback }));
      delete peer.report; peer.status = 'offline'; fixture.emit();
    });
    await currentLayer().getByText('「工作间 up」离线，暂不能提交', { exact: true }).first().waitFor();
    assert.deepEqual(await tabs().allTextContents(), ['待处理3']);
    assert.equal(await check.isDisabled(), true);
    assert.equal(await dock().count(), 0);
    await savedFeedback().getByRole('button', { name: '2 条保留草稿' }).waitFor();
    await page.evaluate(() => {
      const peer = fixture.links.peers[0]; peer.report = fixture.connectedReport; delete peer.offlineFeedback;
      peer.status = 'connected'; fixture.emit();
    });
    await dock().getByRole('button', { name: '提交 2 条' }).click();
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    const writes = await page.evaluate(() => fixture.calls.filter(c => ['workspace.linkFeedback', 'project.feedback'].includes(c.name)));
    assert.deepEqual(writes.map(c => [c.name, c.input.id, c.input.projectId]), [['workspace.linkFeedback', 'up', 'p1']]);
    assert.equal(await page.evaluate(() => fixture.linkTimeoutMs), 30_000);
    assert.deepEqual(writes[0].input.items.map(i => [i.taskId, i.result]), [['t1', 'discarded'], ['second', 'passed']]);
  });
  await setup({ width: 1040, delegatedFeedback: true, laggingReport: true });
  await test('delegated feedback uses the home inbox, one submit bar, and the original retry request', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await currentLayer().getByRole('button', { name: '工作间 up', exact: true }).click();
    const permission = currentLayer().getByRole('checkbox', { name: '允许对方代为处理' });
    const scope = currentLayer().getByLabel('开放范围', { exact: true });
    assert.equal(await permission.isEnabled(), false);
    await scope.selectOption('details');
    await permission.check();
    await currentLayer().getByText('对方提交的决定、验收和受阻答复会直接在本机生效。').waitFor();
    for (const text of ['对方提交的决定、验收和受阻答复会直接在本机生效。', '以后新加的项目也会自动开放给对方']) {
      assert.equal(await currentLayer().getByText(text, { exact: true }).evaluate(e => getComputedStyle(e).fontSize), '14px');
    }
    await currentLayer().getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.find(c => c.input?.operation === 'share').input.delegateFeedback), true);
    await currentLayer().getByRole('button', { name: '修改', exact: true }).click();
    await scope.selectOption('summary');
    assert.equal(await permission.isEnabled(), false);
    assert.equal(await permission.isChecked(), false);
    await home();
    await page.evaluate(() => {
      const remote = fixture.links.peers[0].report.projects[0].feedback;
      remote.tasks.push({ id: 'b', title: '对方等待补建', phase: 'blocked', blockedRevision: 3, progress: '请补建', acceptance: [], decisions: [], artifacts: [] });
      fixture.emit();
    });
    await row('对方设计决定').click();
    await currentLayer().getByRole('radio', { name: '浅色', exact: true }).check();
    await row('对方等待补建').click();
    await currentLayer().getByRole('textbox', { name:'受阻备注' }).fill('已补建');
    await row('对方页面交付').click();
    await currentLayer().getByRole('button', { name: '打开成果 · 设计原稿 · v1', exact: true }).getByText('文件', { exact: true }).waitFor();
    await currentLayer().getByRole('button', { name: '打开成果 · 网页预览 · v1', exact: true }).click();
    const remoteRow = row('对方页面交付').locator('..');
    await remoteRow.getByText(/对方示例项目/).waitFor();
    await review('对方页面交付').check();
    await currentLayer().getByRole('textbox', { name: '通过留言（选填）' }).fill('按报告里的建议开始修改');
    await review('页面交付 · 示例项目').check();
    await page.evaluate(() => {
      const peer = fixture.links.peers[0]; fixture.remoteReport = peer.report;
      peer.offlineFeedback = peer.report.projects; delete peer.report; peer.status = 'offline'; fixture.emit();
    });
    await dock().getByRole('button', { name: '已选 2 条 · 3 条保留草稿' }).waitFor();
    assert.equal(await dock().getByRole('button', { name: '提交 2 条' }).isEnabled(), true);
    assert.equal(await row('对方页面交付').isVisible(), true);
    await page.evaluate(() => {
      const peer = fixture.links.peers[0]; peer.report = fixture.remoteReport; delete peer.offlineFeedback; peer.status = 'connected'; fixture.emit();
    });
    await dock().getByRole('button', { name: '提交 5 条' }).click();
    await page.getByRole('status').filter({ hasText: '已提交 3 条' }).waitFor();
    const calls = await page.evaluate(() => fixture.calls.filter(c => ['project.feedback', 'workspace.linkFeedback'].includes(c.name)));
    const local = calls.filter(c => c.name === 'project.feedback'), remote = calls.filter(c => c.name === 'workspace.linkFeedback');
    assert.deepEqual(local.map(c => [c.input.projectId, c.input.items.length]), [['p1', 2]]);
    assert.deepEqual(remote.map(c => [c.input.projectId, c.input.items.length]), [['p1', 3], ['p1', 3]]);
    assert.deepEqual(remote[0].input.items.find(i => i.kind === 'blocked'), {taskId:'b', kind:'blocked', itemId:'b', itemRevision:3, note:'已补建'});
    assert.deepEqual(remote[0].input.items.find(i => i.kind === 'acceptance'), {taskId:'t1', kind:'acceptance', itemId:'remote-a', itemRevision:1,
      reviewTotal:1, result:'passed', note:'按报告里的建议开始修改', fingerprint:'version-1-remote-a'});
    assert.deepEqual(remote[0], remote[1]);
    assert.equal(await page.evaluate(() => fixture.calls.find(c => c.name === 'project.openArtifact').input.artifactId), 'web');
  });
  const selectTwoPeerProjects = async () => {
    await setup({ width: 1040, delegatedFeedback: true, peerProjectPage: true, delayLinkReply: true });
    await page.evaluate(() => {
      const projects = fixture.links.peers[0].report.projects;
      const project = structuredClone(projects[0]);
      const title = '对方移动端交付';
      Object.assign(project, { id: 'p2', name: '对方移动项目', pending: 1, tasks: [{ ...project.tasks[0], title }] });
      project.feedback.tasks = [{ ...project.feedback.tasks[0], title }];
      projects.push(project);
      fixture.emit();
    });
    await review('对方页面交付').check();
    await review('对方移动端交付').check();
    await dock().getByRole('button', { name: '提交 2 条' }).click();
  };
  await test('batch claims and submits two projects on one peer in order', async () => {
    await selectTwoPeerProjects();
    const finish = async count => {
      await page.waitForFunction(() => !!fixture.finishLinkReply);
      const state = await page.evaluate(() => {
        const calls = fixture.calls.filter(c => c.name === 'workspace.linkFeedback').map(c => [c.input.id, c.input.projectId]);
        const claims = Object.entries(fixture.stored['panel.feedbackState']).filter(([, sheet]) => sheet.attempt?.checkingUntil).map(([id]) => id);
        fixture.finishLinkReply();
        return { calls, claims };
      });
      assert.deepEqual(state.calls, [['up', 'p1'], ['up', 'p2']].slice(0, count));
      assert.deepEqual(state.claims, [JSON.stringify(['up', 'p' + count])]);
    };
    await finish(1);
    await finish(2);
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    assert.equal(await page.getByText('正在确认上次提交，请稍候').count(), 0);
  });
  await test('a timed-out project and a failed preflight share the batch alert', async () => {
    await selectTwoPeerProjects();
    await page.waitForFunction(() => !!fixture.finishLinkReply);
    await page.evaluate(() => {
      fixture.linkTimeout = true;
      fixture.overviewFailures = 10;
      delete fixture.links.peers[0].report.projects[1].feedback;
      fixture.finishLinkReply();
    });
    const alert = page.getByRole('alert');
    await alert.filter({ hasText: '「对方移动项目 · 工作间 up」未确认提交：项目已隐藏或读不到' })
      .filter({ hasText: '「对方示例项目 · 工作间 up」未确认提交：连接超时' }).waitFor();
    await alert.getByRole('button', { name: '关闭提示' }).click();
    await alert.waitFor({ state: 'hidden' });
  });
  let uncertainStorage;
  await setup({ width: 1040, delegatedFeedback: true });
  await test('dismissed timeout stays closed after refresh and reopen; offline attempts are never retried', async () => {
    await review('对方页面交付').check();
    await page.evaluate(() => { fixture.linkTimeout = true; fixture.links.peers[0].report.projects[0].feedback.revision = 7; });
    await dock().getByRole('button', { name: '提交 1 条' }).click();
    await page.waitForFunction(() => Object.values(fixture.stored['panel.feedbackState']).some(s => s.attempt?.autoChecked));
    await page.getByRole('button', { name: '关闭提示' }).click();
    await page.getByRole('alert').waitFor({ state: 'hidden' });
    await page.evaluate(() => fixture.emit());
    const stored = await page.evaluate(() => fixture.stored);
    const sheet = stored['panel.feedbackState']['["up","p1"]'];
    assert.equal(sheet.attempt.input.revision, 7);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.linkFeedback').length), 2);
    delete sheet.attempt.autoChecked; // Reopen with a persisted timeout still due for its first check.
    uncertainStorage = stored;
    await setup({ width: 1040, delegatedFeedback: true, stored, offlinePeer: true });
    await savedFeedback().getByText('「工作间 up」离线，暂不能提交').waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.linkFeedback').length), 0);
  });
  await test('a newer complete report requires proof for the original items', async () => {
    await page.evaluate(() => {
      const peer = fixture.links.peers[0];
      peer.report = { projects: peer.offlineFeedback };
      const feedback = peer.report.projects[0].feedback;
      feedback.revision = 30;
      feedback.tasks = feedback.tasks.filter(t => t.id !== 't1');
      fixture.lostLinkFeedback = fixture.stored['panel.feedbackState']['["up","p1"]'].attempt.input.requestId;
      peer.status = 'connected'; fixture.emit();
    });
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    const writes = await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.linkFeedback').map(c => c.input));
    assert.deepEqual(writes, [{ id: 'up', ...uncertainStorage['panel.feedbackState']['["up","p1"]'].attempt.input }]);
    assert.equal(await page.evaluate(() => fixture.stored['panel.feedbackState']['["up","p1"]'].attempt), undefined);
  });
  await setup({ width: 1040, delegatedFeedback: true, stored: uncertainStorage, rejectLinkFeedback: true });
  await test('definitive rejection on reopen displays its reason after the old timeout was dismissed', async () => {
    await page.getByRole('alert').filter({ hasText: '项目已更新' }).waitFor();
    assert.equal(await page.evaluate(() => fixture.stored['panel.feedbackState']['["up","p1"]'].attempt.rejected), true);
  });
  await setup();
  await test('workspace name saves independently of invalid network draft and updates the organization', async () => {
    await page.getByRole('button', { name: '＋ 连接', exact: true }).click();
    const advanced = page.getByRole('button', { name: '高级', exact: true }).locator('..');
    const name = page.getByLabel('工作间名称', { exact: true });
    assert.equal(await advanced.getByLabel('工作间名称', { exact: true }).count(), 0);
    assert.equal(await name.isVisible(), true);
    await advanced.locator('.fold-h').click();
    await advanced.getByLabel('监听 IP', { exact: true }).fill('invalid');
    await name.fill('更新后的工作间');
    await page.getByRole('button', { name: '保存名称', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '名称已保存' }).waitFor();
    assert.equal(await advanced.getByLabel('监听 IP', { exact: true }).inputValue(), 'invalid');
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.name === 'workspace.links').map(c => c.input)), [
      { operation: 'rename', revision: 1, name: '更新后的工作间' }
    ]);
    await home();
    await page.locator('[data-workspace=self]').getByText('更新后的工作间', { exact: true }).waitFor();
  });
  await setup();
  await test('relation suggestions are drafts, user edits survive relation switches, later relation preserves sharing', async () => {
    await page.locator('[data-workspace=free]').getByRole('button', { name: '标关系' }).click();
    await page.getByRole('radio', { name: '上级' }).check();
    assert.equal(await page.getByLabel('开放范围').inputValue(), 'summary');
    assert.equal(await page.getByText(/派活|往来请求/).count(), 0);
    assert.equal(await page.getByRole('checkbox', { name: '全部项目', exact: true }).isChecked(), true);
    assert.equal(await page.getByRole('checkbox', { name: '示例项目', exact: true }).isDisabled(), true);
    assert.equal(await page.evaluate(() => fixture.links.peers.find(p => p.id === 'free').relation), undefined);
    await page.getByLabel('开放范围').selectOption('details'); await page.getByRole('radio', { name: '下级' }).check();
    assert.equal(await page.getByLabel('开放范围').inputValue(), 'details');
    await page.getByRole('button', { name: '保存', exact: true }).click(); await currentLayer().getByRole('button', { name: '修改', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => fixture.links.peers.find(p => p.id === 'free').scope), 'details');
    assert.deepEqual(await page.evaluate(() => fixture.calls.find(c => c.input?.operation === 'share').input.projectIds), []);
    assert.equal(await page.evaluate(() => fixture.links.peers.find(p => p.id === 'free').allProjects), true);
    assert.equal(await currentLayer().getByRole('radio').count(), 4);
    await page.getByRole('radio', { name: '平级' }).check(); assert.equal(await page.getByLabel('开放范围').count(), 0);
    await page.getByRole('button', { name: '保存', exact: true }).click(); await page.waitForFunction(() => fixture.links.peers.find(p => p.id === 'free').relation === 'peer');
    assert.equal(await page.evaluate(() => fixture.links.peers.find(p => p.id === 'free').scope), 'details');
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.input?.operation === 'share').length), 1);
  });
  await setup({ manyProjects: true });
  await test('all projects disables checked project options, summarizes the saved scope and restores previous checks', async () => {
    const node = page.locator('[data-workspace=free]');
    const openPeer = async () => {
      const settings = node.getByRole('button', { name: '连接设置' });
      if (!await settings.isVisible()) await node.locator('.wsr-h').click();
      await settings.click();
    };
    await openPeer();
    await page.getByLabel('开放范围').selectOption('summary');
    assert.equal(await page.getByText(/派活|往来请求/).count(), 0);
    const selectAll = page.getByRole('checkbox', { name: '全部项目', exact: true });
    const first = page.getByRole('checkbox', { name: '示例项目', exact: true });
    const second = page.getByRole('checkbox', { name: '项目 2', exact: true });
    await first.check();
    await selectAll.check();
    assert.deepEqual(await page.getByRole('region', { name: '开放哪些项目' }).locator('input[type=checkbox]').evaluateAll(inputs => inputs.slice(1).map(i => i.checked && i.disabled)), Array(14).fill(true));
    assert.equal(await selectAll.evaluate(e => document.activeElement === e), true);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await currentLayer().getByRole('region', { name: '向对方开放' }).getByText(/全部项目/).waitFor();
    assert.equal(await first.count(), 0);
    await home();
    assert.equal(await node.getByText(/你开放：全部项目/).count(), 0);
    await project();
    await page.getByRole('button', { name: '项目设置', exact: true }).click();
    await page.getByRole('region', { name: '开放给了谁' }).getByText('工作间 free', { exact: true }).waitFor();
    await home(); await openPeer();
    await page.getByRole('button', { name: '修改', exact: true }).click();
    await selectAll.uncheck();
    assert.equal(await first.isChecked() && await first.isEnabled(), true);
    assert.equal(!await second.isChecked() && await second.isEnabled(), true);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.input?.operation === 'share').map(c => [c.input.allProjects, c.input.projectIds])), [[true, ['p1']], [false, ['p1']]]);
  });
  await setup();
  await test('host agents distinguish need/work and show one unreadable notice', async () => { await page.getByRole('button', { name: '全部 agent', exact: true }).click(); assert.equal(await page.locator('[data-st=need]').count(), 1); assert.equal(await page.locator('[data-st=work]').count(), 1); assert.ok(!(await page.locator('[data-st=work]').innerText()).includes('未核实')); await page.evaluate(() => { fixture.live.ok = false; fixture.live.agents = []; fixture.emitAgents(); }); await page.getByText(/agent 状态暂时读不到/).waitFor(); assert.equal(await page.locator('.notes').getByText('agent 状态暂时读不到', { exact: true }).count(), 1); });
  await setup({ inboxBatch: true });
  await test('home drops removed projects and stale details while showing registered projects without workspaces', async () => {
    const local = page.locator('[data-workspace=self]');
    await local.getByRole('button', { name: '示例项目', exact: true }).click();
    await page.evaluate(() => {
      fixture.removedProjects = ['p1']; fixture.workspaceTarget = { error: '这个项目当前没有工作区' };
      fixture.projects[1].tasks[0].artifacts = [{ id: 'local', label: '本机成果', version: 'v1', url: '/example/file' }, { id: 'link', label: '网页成果', version: 'v1', url: 'https://example.com/' }];
      fixture.projects[1].tasks[0].acceptance[0].artifactIds = ['local', 'link'];
      fixture.emit();
    });
    await page.getByRole('alert').filter({ hasText: '项目已从 Orca 移除' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '打开会话', exact: true }).count(), 0);
    await home();
    await local.getByRole('button', { name: '移动项目', exact: true }).waitFor();
    assert.equal(await local.locator('.pcard').count(), 1);
    await rail().getByText('页面交付', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(await page.locator('.inbox .pill').innerText(), '1');
    await local.getByRole('button', { name: '移动项目', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '打开会话', exact: true }).isDisabled(), true);
    await page.getByText('这个项目当前没有工作区', { exact: true }).waitFor();
    await page.getByRole('tab', { name: '任务', exact: true }).click();
    await page.getByRole('button', { name: '移动端交付', exact: true }).click();
    await page.getByRole('button', { name: '成果', exact: true }).click();
    await page.getByRole('button', { name: '打开成果 · 本机成果 · v1', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '打不开「本机成果」：此格式无法跨工作区打开' }).waitFor();
    await page.getByRole('button', { name: '网页成果 · v1', exact: true }).click();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').at(-1).input.artifactId), 'link');
  });
  await setup({ inboxBatch: true, boundMainFolder: true, width: 1040 });
  await test('the home project cards omit the bound main directory but retain the main agent', async () => {
    const local = page.locator('[data-workspace=self]');
    await local.getByRole('button', { name: '移动项目', exact: true }).waitFor();
    await local.getByText(/工作间主会话/).waitFor();
    assert.equal(await local.getByRole('button', { name: '主会话目录', exact: true }).count(), 0);
    assert.equal(await rail().getByRole('button', { name: '页面交付', exact: true }).count(), 0);
    assert.equal(await rail().getByRole('button', { name: '等批准', exact: true }).count(), 0);
  });
  await setup({ holdAgents: true });
  await test('project opens while agent status is pending and stays usable after timeout', async () => {
    await project();
    await page.getByRole('tab', { name: '任务', exact: true }).click();
    await page.getByRole('button', { name: '页面交付', exact: true }).waitFor();
    await page.evaluate(() => fixture.agentTimeout());
    await currentLayer().getByText('agent 状态暂时读不到', { exact: true }).waitFor();
    assert.equal(await page.locator('.dock .toast:visible').count(), 0);
    await page.getByRole('button', { name: '页面交付', exact: true }).click();
    await currentLayer().getByText('已交付', { exact: true }).waitFor();
  });
  await setup({ manyProjects: true });
  await test('agent failure and truncation each render once across home, project and task pages', async () => {
    await page.evaluate(() => { fixture.live.ok = false; fixture.emitAgents(); });
    await page.getByText(/agent 状态暂时读不到/).waitFor();
    await project();
    assert.equal(await currentLayer().getByText('agent 状态暂时读不到', { exact: true }).count(), 1);
    await page.getByRole('tab', { name: '任务', exact: true }).click();
    await page.getByRole('button', { name: '页面交付', exact: true }).click();
    assert.equal(await currentLayer().getByText('agent 状态暂时读不到', { exact: true }).count(), 1);
    await page.evaluate(() => { fixture.live.ok = true; fixture.live.truncated = true; fixture.emitAgents(); });
    await currentLayer().getByText('agent 状态未全部读取', { exact: true }).waitFor();
    assert.equal(await currentLayer().getByText('agent 状态暂时读不到', { exact: true }).count(), 0);
  });
  await setup({ manyProjects: true });
  await test('fourteen projects keep up to three active agent rows; completed-only cards have only a header', async () => {
    await page.evaluate(() => {
      const a = fixture.live.agents[0];
      fixture.live.agents.push(...Array.from({ length: 3 }, (_, i) => ({ ...a, id: 'extra' + i, state: 'work' })),
        ...['p1', 'p1', 'p2', 'p2'].map((projectId, i) => ({ ...a, id: 'done' + i, projectId, state: 'done' })),
        { ...a, id: 'work-p3', projectId: 'p3', state: 'work', title: '项目三工作' });
      fixture.emitAgents();
    });
    await page.locator('[data-project=p3] .pcard-agent').waitFor();
    assert.equal(await page.locator('[data-project]').count(), 14);
    assert.equal(await page.locator('[data-project=p1] .pcard-agent').count(), 3);
    assert.equal(await page.locator('[data-project=p1] .pcard-b').getByText(/已完成/).count(), 0);
    assert.equal(await page.locator('[data-project=p2] .pcard-agent').count(), 0);
    assert.equal(await page.locator('[data-project=p2] .pcard-b').count(), 0);
    assert.equal(await page.locator('[data-project=p3] .pcard-agent').count(), 1);
    assert.equal(await page.locator('[data-project=p1] .dot.need').count(), 1);
    assert.equal(await page.locator('[data-project=p1] .dot.work').count(), 2);
    assert.equal(await page.locator('[data-project]').evaluateAll(cards => cards.filter(c => !['p1', 'p2', 'p3'].includes(c.dataset.project)).every(c => c.children.length === 1 && c.firstElementChild.matches('.pcard-h'))), true);
    const search = page.getByRole('searchbox', { name: '找项目' });
    assert.equal(await search.getAttribute('placeholder'), '输入项目名');
    await search.fill('项目 3'); await page.waitForFunction(() => document.querySelectorAll('[data-project]').length === 1);
    assert.equal(await page.locator('[data-project=p3] .pcard-agent').count(), 1);
    await search.fill(''); await page.waitForFunction(() => document.querySelectorAll('[data-project]').length === 14);
    await page.evaluate(() => { fixture.live.ok = false; fixture.emitAgents(); });
    await page.getByText(/agent 状态暂时读不到/).waitFor();
    assert.equal(await rail().locator('.pill').innerText(), '1');
    assert.equal(await page.locator('[data-project] .pcard-b').count(), 0);
  });
  await setup({ manyProjects: true, idleProjects: true });
  await test('projects without tasks stay visible while agents work or need input; done-only projects stay folded', async () => {
    await page.evaluate(() => {
      const a = fixture.live.agents[0];
      fixture.live.agents = [{ ...a, id: 'work-p2', projectId: 'p2', state: 'work' }, { ...a, id: 'need-p3', projectId: 'p3', state: 'need' }, { ...a, id: 'done-p4', projectId: 'p4', state: 'done' }];
      fixture.emitAgents();
    });
    await page.locator('[data-project=p2] .pcard-agent').waitFor();
    for (const id of ['p1', 'p2', 'p3']) assert.equal(await page.locator(`[data-project=${id}]`).isVisible(), true);
    assert.equal(await page.locator('[data-project=p4], [data-project=p5]').count(), 0);
    const idle = page.getByRole('button', { name: /^还没有任务的项目/ });
    await idle.click();
    for (const id of ['p4', 'p5']) assert.equal(await page.locator(`.fold-b [data-project=${id}]`).isVisible(), true);
    await page.evaluate(() => { fixture.live.agents.find(a => a.projectId === 'p2').state = 'done'; fixture.emitAgents(); });
    await page.locator('.fold-b [data-project=p2]').waitFor();
    assert.equal(await page.locator('[data-project=p3]').isVisible(), true);
    await page.evaluate(() => { fixture.live.ok = false; fixture.emitAgents(); });
    await page.getByText(/agent 状态暂时读不到/).waitFor();
    assert.equal(await page.locator('.fold-b [data-project=p3]').count(), 1);
    assert.equal(await page.locator('[data-project=p1]').isVisible(), true);
  });
  for (const [dataset, fixture, width, theme] of [
    ['daily', { inboxBatch: true }, 320, 'light'],
    ['daily', { inboxBatch: true }, 320, 'dark'],
    ['daily', { inboxBatch: true }, 400, 'light'],
    ['daily', { inboxBatch: true }, 400, 'dark'],
    ['daily', { inboxBatch: true }, 1040, 'light'],
    ['daily', { inboxBatch: true }, 1040, 'dark'],
    ['busy', { manyProjects: true, longInbox: true }, 400, 'dark'],
    ['empty', { empty: true, unbound: true }, 1040, 'light'],
  ]) {
    await setup({ ...fixture, width });
    await test(`${dataset} · ${theme} · ${width}: no overflow and original Orca styling`, async () => {
      await page.evaluate(theme => { document.documentElement.className = theme; }, theme);
      assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
      assert.equal(await page.locator('.wsr.me>.wsr-top').evaluate(e => getComputedStyle(e).backgroundColor), theme === 'dark' ? 'rgb(229, 229, 229)' : 'rgb(23, 23, 23)');
      if (dataset !== 'empty') assert.equal(await page.locator('.pcard').first().evaluate(e => getComputedStyle(e).borderTopWidth), '0px');
      if (dataset === 'daily' && width === 320) {
        const orgFree = await page.locator('.org-free').evaluate(e => ({ gap: getComputedStyle(e).rowGap, mt: getComputedStyle(e).marginTop }));
        assert.deepEqual(orgFree, { gap: '4px', mt: '4px' });
      }
    });
  }
  await setup({ width: 1160, delegatedFeedback: true });
  await test('attention cards render inline image gallery, cache previews, heal offline/refresh errors, launch thumbnails externally, clamp long details and avoid overflow', async () => {
    const longDetails = [
      '第一行验收说明：请检查顶部导航、卡片层级与图像比例是否在窄侧栏与宽屏详情栏都保持清晰紧凑，无横向溢出。',
      '第二行验收说明：单图展示采用清晰主图预览，多图展示采用两列缩略图网格，超过四张支持按需展开其余图片。',
      '第三行验收说明：点击任意缩略图可直接通过系统打开图片，同时保留右键菜单与共享文件另存入口。',
      '第四行验收说明：长段文字说明默认折叠为三行，展开后在刷新或事件推送时保持用户的展开状态不被重置。'
    ].join('\n');
    await page.evaluate(details => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=';
      const t = fixture.project.tasks[0];
      t.artifacts = [
        { id: 'img-single', label: '首页主图', version: 'v1', url: '/example/shots/home.png' },
        { id: 'img-expired', label: '已过期旧图', version: 'v0', url: '/example/shots/old.png', expired: true },
        { id: 'doc-md', label: '说明文档', version: 'v1', url: '/example/docs/readme.md' },
        { id: 'img-1', label: '截图 1', version: 'v1', url: '/example/shots/1.png' },
        { id: 'img-2', label: '截图 2', version: 'v1', url: '/example/shots/2.png' },
        { id: 'img-3', label: '截图 3', version: 'v1', url: '/example/shots/3.png' },
        { id: 'img-4', label: '截图 4', version: 'v1', url: '/example/shots/4.png' },
        { id: 'img-5', label: '截图 5', version: 'v1', url: '/example/shots/5.png' }
      ];
      t.acceptance[0].details = details;
      t.acceptance[0].artifactIds = ['img-single', 'img-expired', 'doc-md'];
      t.acceptance[1].artifactIds = ['img-1', 'img-2', 'img-3', 'img-4', 'img-5'];
      fixture.delayPreview = { 'img-single': true };
      fixture.previewErrors = { 'img-4': '临时读取失败', 'remote-img': '对端临时断线' };
      const remoteTask = fixture.links.peers[0].report.projects[0].feedback.tasks[0];
      remoteTask.artifacts = [
        { id: 'remote-img', label: '对方截图', version: 'v1', kind: 'image', url: '' },
        { id: 'web', label: '网页预览', version: 'v1', url: 'https://example.com/preview' }
      ];
      remoteTask.acceptance[0].artifactIds = ['remote-img', 'web'];
      fixture.peerFiles = { 'remote-img': { name: 'remote.png', type: 'image/png', data: png, method: 'direct' } };
      fixture.project.revision++;
      fixture.calls.length = 0;
      fixture.emit('p1');
    }, longDetails);
    const body = await openReview('页面交付');
    const card1 = body.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a1', exact: true }) });
    const card2 = body.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a2', exact: true }) });
    // Opening a thumbnail does not wait for its inline preview.
    await page.waitForFunction(() => typeof fixture.finishPreview === 'function');
    const singleTrigger = card1.getByRole('button', { name: '打开成果 · 首页主图 · v1', exact: true });
    const checkThumbnail = async (trigger, expected) => {
      const opened = () => page.evaluate(() => fixture.calls.filter(c => c.name === 'project.openArtifact').map(c => c.input));
      const before = await opened();
      await trigger.click();
      assert.deepEqual(await opened(), [...before, { projectId: 'p1', taskId: 't1', ...expected }]);
      assert.equal(await page.locator('dialog.artifact-preview').count(), 0);
    };
    await checkThumbnail(singleTrigger, { artifactId: 'img-single' });
    await page.evaluate(() => fixture.finishPreview());
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.artifactPreview' && c.input.artifactId === 'img-single' && c.input.offset === undefined).length), 1);
    await card1.locator('.artifact-gallery.single img.artifact-thumb-img').waitFor();
    assert.equal(await card1.locator('.artifact-thumb').count(), 1);
    assert.ok((await card1.locator('.artifact-thumb').boundingBox()).width >= 160);
    assert.equal(await card1.getByRole('button', { name: '打开成果 · 说明文档 · v1', exact: true }).count(), 1);
    assert.equal(await card1.getByText('已过期旧图').count(), 0);
    const singleStyle = await card1.locator('.artifact-gallery.single img.artifact-thumb-img').evaluate(img => ({
      complete: img.complete, naturalWidth: img.naturalWidth, src: img.src,
      maxHeight: getComputedStyle(img).maxHeight, maxWidth: getComputedStyle(img).maxWidth
    }));
    assert.equal(singleStyle.complete && singleStyle.naturalWidth > 0, true);
    assert.equal(singleStyle.src.startsWith('blob:'), true);
    assert.equal(singleStyle.maxHeight, 'none');
    assert.equal(singleStyle.maxWidth, '100%');

    // Card 2: 5 images -> 2-column grid capped at 4 + expand button + img-4 error fallback + img-5 lazy.
    await card2.locator('.artifact-gallery.grid .artifact-thumb-img').first().waitFor();
    await card2.getByRole('button', { name: '重试预览', exact: true }).waitFor();
    assert.equal(await card2.locator('.artifact-thumb-fallback > .any').evaluate(e => getComputedStyle(e).fontSize), '14px');
    assert.equal(await card2.locator('.artifact-thumb').count(), 4);
    assert.equal(await card2.getByRole('button', { name: '展开其余 1 张', exact: true }).count(), 1);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'project.artifactPreview' && c.input.artifactId === 'img-5')), false);

    // H3: Manual refresh clears inline error cache so failed img-4 auto-recovers without clicking Retry.
    await page.evaluate(() => { delete fixture.previewErrors['img-4']; });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.top button.spin'));
    await card2.locator('.artifact-thumb.is-error').waitFor({ state: 'detached' });
    await card2.getByRole('button', { name: '展开其余 1 张', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.artifact-gallery.grid img.artifact-thumb-img').length === 5);
    await card2.getByRole('button', { name: '收起图片', exact: true }).waitFor();

    // Cache prevents duplicate requests across refresh and when opening the original.
    const beforeRefreshCalls = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.artifactPreview').length);
    await page.evaluate(() => { fixture.emit('p1'); });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.artifactPreview').length), beforeRefreshCalls);
    assert.equal(await card1.locator('.artifact-gallery.single img.artifact-thumb-img').evaluate(img => img.src), singleStyle.src);
    await checkThumbnail(singleTrigger, { artifactId: 'img-single' });
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.artifactPreview').length), beforeRefreshCalls);

    // Right-click menu on thumbnail retains folder/open actions.
    await rightClickArtifact(singleTrigger);
    const menu = page.getByRole('menu', { name: '成果操作' });
    await menu.waitFor();
    assert.equal(await menu.getByRole('menuitem', { name: '打开所在文件夹', exact: true }).count(), 1);
    assert.equal(await menu.getByRole('menuitem', { name: '打开成果', exact: true }).count(), 1);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });

    // Long details default 3-line clamp + expand/collapse preserved across refresh.
    const detailsNode = card1.locator('.card-details');
    assert.equal(await detailsNode.evaluate(el => el.classList.contains('clamped') && parseFloat(getComputedStyle(el).maxHeight) > 0 && getComputedStyle(el).maskImage !== 'none'), true);
    const toggle = card1.getByRole('button', { name: '展开说明', exact: true });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await detailsNode.evaluate(el => !el.classList.contains('clamped')), true);
    assert.equal(await card1.getByRole('button', { name: '收起', exact: true }).getAttribute('aria-expanded'), 'true');
    await page.evaluate(() => { fixture.emit('p1'); });
    await page.waitForTimeout(80);
    assert.equal(await detailsNode.evaluate(el => !el.classList.contains('clamped')), true);
    await card1.getByRole('button', { name: '收起', exact: true }).click();
    assert.equal(await detailsNode.evaluate(el => el.classList.contains('clamped')), true);

    // H3: Cross-workspace inline image error auto-heals when peer reconnects (offline -> connected).
    const remoteBody = await openReview('对方页面交付');
    const remoteCard = remoteBody.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 remote-a', exact: true }) });
    await remoteCard.scrollIntoViewIfNeeded();
    await remoteCard.locator('.artifact-thumb.is-error').waitFor();
    await page.evaluate(() => {
      delete fixture.previewErrors['remote-img'];
      const peer = fixture.links.peers[0];
      fixture.savedReport = peer.report;
      peer.offlineFeedback = peer.report.projects; delete peer.report; peer.status = 'offline';
      fixture.emit();
    });
    await remoteBody.getByText(/离线，暂不能提交/).waitFor();
    await page.evaluate(() => {
      const peer = fixture.links.peers[0];
      peer.report = fixture.savedReport; delete peer.offlineFeedback; peer.status = 'connected';
      fixture.emit();
    });
    await remoteCard.locator('.artifact-gallery.single img.artifact-thumb-img').waitFor();
    assert.equal(await remoteCard.locator('.artifact-gallery.single img.artifact-thumb-img').evaluate(img => img.complete && img.naturalWidth > 0), true);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'workspace.linkArtifact' && c.input.artifactId === 'remote-img')), true);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'workspace.readLinkArtifact' && c.input.key === 'peer-remote-img')), true);

    await checkThumbnail(remoteCard.locator('.artifact-thumb-btn'), { artifactId: 'remote-img', connectionId: 'up' });

    // No horizontal overflow in wide or narrow viewport.
    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await page.setViewportSize({ width: 400, height: 900 });
    assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  });
  await setup({ width: 1160, delegatedFeedback: true, feedbackDecisions: true });
  await test('dual-track summaryImage cards handle viewBox-only SVG, HTTP fallback/retry, scrollbar click, decision h3, and remote lazy load', async () => {
    httpSummaryOk = false;
    const httpUrl = `http://127.0.0.1:${server.address().port}/fixture-http-summary.png`;
    const plainText = '纯文字伴随版：提交 hash abc1234；核对 /example/docs/readme.md；未验边界：真机暗色模式。';
    const decisionText = '决策纯文字版：方案甲采用漫画双轨展示，方案乙保留纯列表。';
    await page.evaluate(({ plainText, decisionText, httpUrl }) => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=';
      const tallSvg = btoa('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="520"><rect width="240" height="520" fill="#6366f1"/></svg>');
      const viewBoxOnlySvg = btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120" fill="#0ea5e9"/></svg>');
      const t = fixture.project.tasks[0];
      t.artifacts = [
        { id: 'doc-real', label: '交付说明文档', version: 'v1', url: '/example/docs/readme.md' },
        { id: 'shot-real', label: '真实成果截图', version: 'v1', url: '/example/shots/real.png' }
      ];
      t.acceptance = [
        { id: 'acc-comic', title: '双轨漫画验收', details: plainText, summaryImage: '/example/comics/acc-comic.svg', artifactIds: ['doc-real', 'shot-real'], revision: 2, status: 'pending', history: [], fingerprint: 'a'.repeat(64) },
        { id: 'acc-empty-text', title: '纯图验收卡', details: '', summaryImage: '/example/comics/only-comic.svg', artifactIds: ['doc-real'], revision: 1, status: 'pending', history: [], fingerprint: 'b'.repeat(64) },
        { id: 'acc-http', title: '外链摘要图卡', details: '外链摘要图纯文字', summaryImage: httpUrl, artifactIds: [], revision: 1, status: 'pending', history: [], fingerprint: 'c'.repeat(64) }
      ];
      fixture.previewFiles = {
        'summary:acceptance:acc-comic': { name: 'acc-comic.svg', type: 'image/svg+xml', data: tallSvg },
        'summary:acceptance:acc-empty-text': { name: 'only-comic.svg', type: 'image/svg+xml', data: viewBoxOnlySvg },
        'shot-real': { name: 'real.svg', type: 'image/svg+xml', data: tallSvg }
      };
      fixture.project.tasks[1].decisions[0].question = decisionText;
      fixture.project.tasks[1].decisions[0].summaryImage = '/example/comics/decision-comic.png';
      fixture.project.tasks[1].decisions[0].presentationRevision = 3;
      const remoteTask = fixture.links.peers[0].report.projects[0].feedback.tasks[0];
      remoteTask.artifacts = [
        { id: 'remote-doc', label: '对方说明', version: 'v1', url: 'https://example.com/doc' },
        { id: 'remote-long-txt', label: '长文本', version: 'v1', url: '' }
      ];
      remoteTask.acceptance[0].details = '对端纯文字说明：用于按需展开核对。';
      remoteTask.acceptance[0].hasSummaryImage = true;
      remoteTask.acceptance[0].artifactIds = ['remote-doc', 'remote-long-txt'];
      fixture.peerFiles = {
        'summary:acceptance:remote-a': { name: 'peer-comic.png', type: 'image/png', data: png, method: 'direct' },
        'remote-long-txt': { name: 'long.txt', type: 'text/plain', data: btoa('line\n'.repeat(240)), method: 'direct' }
      };
      fixture.project.revision++;
      fixture.calls.length = 0;
      fixture.emit('p1');
    }, { plainText, decisionText, httpUrl });

    const body = await openReview('页面交付');
    const cardComic = body.locator('.card').filter({ has: page.getByRole('heading', { name: '双轨漫画验收', exact: true }) });
    const cardEmpty = body.locator('.card').filter({ has: page.getByRole('heading', { name: '纯图验收卡', exact: true }) });
    const cardHttp = body.locator('.card').filter({ has: page.getByRole('heading', { name: '外链摘要图卡', exact: true }) });

    await cardComic.locator('.summary-image-wrap img.summary-image-img').waitFor();
    const summaryImgMetrics = await cardComic.locator('.summary-image-wrap img.summary-image-img').evaluate(img => ({
      ok: img.complete && img.naturalWidth > 0 && img.src.startsWith('blob:'),
      height: img.getBoundingClientRect().height,
      maxHeight: getComputedStyle(img).maxHeight
    }));
    assert.equal(summaryImgMetrics.ok, true);
    assert.equal(summaryImgMetrics.maxHeight, 'none');
    assert.ok(summaryImgMetrics.height > 420, `expected natural height > 420px, got ${summaryImgMetrics.height}`);
    assert.equal(await cardComic.getByRole('button', { name: '打开成果 · 交付说明文档 · v1', exact: true }).count(), 1);
    await cardComic.locator('.artifact-gallery.single').scrollIntoViewIfNeeded();
    await cardComic.locator('.artifact-gallery.single img.artifact-thumb-img').waitFor();
    assert.ok((await cardComic.locator('.artifact-gallery.single img.artifact-thumb-img').evaluate(img => img.getBoundingClientRect().height)) > 220);
    assert.equal(await cardComic.getByText('acc-comic').count(), 0);

    // Plain text details hidden by default; toggle expands and collapses cleanly.
    assert.equal(await cardComic.locator('.summary-plain-text').count(), 0);
    const plainToggle = cardComic.getByRole('button', { name: '查看纯文字版 ▾', exact: true });
    assert.equal(await plainToggle.getAttribute('aria-expanded'), 'false');
    await plainToggle.click();
    await cardComic.locator('.summary-plain-text').waitFor();
    assert.equal((await cardComic.locator('.summary-plain-text').innerText()).includes(plainText), true);
    await cardComic.getByRole('button', { name: '收起纯文字版 ▴', exact: true }).click();
    await cardComic.locator('.summary-plain-text').waitFor({ state: 'hidden' });

    // M3: viewBox-only SVG does not collapse to 0px and empty details card omits plain-text toggle.
    await cardEmpty.scrollIntoViewIfNeeded();
    await cardEmpty.locator('.summary-image-wrap img.summary-image-img').waitFor();
    const viewBoxWidth = await cardEmpty.locator('.summary-image-wrap img.summary-image-img').evaluate(img => img.getBoundingClientRect().width);
    assert.ok(viewBoxWidth > 100, `expected viewBox-only SVG width > 100px, got ${viewBoxWidth}`);
    assert.equal(await cardEmpty.getByRole('button', { name: '查看纯文字版 ▾', exact: true }).count(), 0);

    // M4: HTTP(S) summaryImage failure renders fallback UI and recovers on retry.
    await cardHttp.scrollIntoViewIfNeeded();
    await cardHttp.locator('.summary-image-fallback').waitFor();
    assert.equal(await cardHttp.locator('.summary-image-fallback > .any').evaluate(e => getComputedStyle(e).fontSize), '14px');
    httpSummaryOk = true;
    await cardHttp.getByRole('button', { name: '重试预览', exact: true }).click();
    await cardHttp.locator('.summary-image-wrap img.summary-image-img').waitFor();
    assert.equal(await cardHttp.locator('.summary-image-wrap img.summary-image-img').evaluate(img => img.complete && img.naturalWidth > 0), true);

    // Clicking comic image opens modal preview; clicking image keeps it open, clicking blank area or backdrop closes it.
    const beforeModalCalls = await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.summaryImagePreview').length);
    await cardComic.getByRole('button', { name: '预览结果图 · 双轨漫画验收', exact: true }).click();
    const dialog = page.locator('dialog.artifact-preview[open]');
    await dialog.locator('img').waitFor();
    assert.equal(await dialog.getByRole('button', { name: '保存到本机', exact: true }).count(), 1);
    assert.equal(await dialog.getByRole('button', { name: '打开成果', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.name === 'project.summaryImagePreview').length), beforeModalCalls);
    await dialog.locator('img').click();
    assert.equal(await dialog.count(), 1);
    await dialog.locator('> div').click({ position: { x: 4, y: 4 } });
    await dialog.waitFor({ state: 'detached' });
    await cardComic.getByRole('button', { name: '预览结果图 · 双轨漫画验收', exact: true }).click();
    await dialog.locator('img').waitFor();
    await page.mouse.click(4, 4);
    await dialog.waitFor({ state: 'detached' });

    // M6: Decision card with summaryImage renders semantic h3 heading, comic inline, and collapsible plain text.
    await row('设计决定').click();
    const decisionCard = currentLayer().locator('.card').filter({ has: page.getByRole('radio', { name: '方案甲', exact: true }) });
    await decisionCard.scrollIntoViewIfNeeded();
    await decisionCard.locator('.summary-image-wrap img.summary-image-img').waitFor();
    assert.equal(await decisionCard.locator('h3').count(), 1);
    assert.equal(await decisionCard.locator('.summary-plain-text').count(), 0);
    await decisionCard.getByRole('button', { name: '查看纯文字版 ▾', exact: true }).click();
    assert.equal((await decisionCard.locator('.summary-plain-text').innerText()).includes(decisionText), true);
    assert.equal(await decisionCard.getByRole('radio', { name: '方案甲', exact: true }).count(), 1);

    // Cross-workspace hasSummaryImage lazy load + L1 scrollbar click does not close preview dialog.
    const remoteBody = await openReview('对方页面交付');
    const remoteCard = remoteBody.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 remote-a', exact: true }) });
    await remoteCard.scrollIntoViewIfNeeded();
    await remoteCard.locator('.summary-image-wrap img.summary-image-img').waitFor();
    assert.equal(await remoteCard.locator('.summary-image-wrap img.summary-image-img').evaluate(img => img.complete && img.naturalWidth > 0 && img.src.startsWith('blob:')), true);
    assert.equal(await remoteCard.locator('.summary-plain-text').count(), 0);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'workspace.linkArtifact' && c.input.artifactId === 'summary:acceptance:remote-a')), true);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.name === 'workspace.readLinkArtifact' && c.input.key === 'peer-summary:acceptance:remote-a')), true);
    // L1: Clicking scrollbar area on a scrollable preview dialog does not close it.
    await rightClickArtifact(remoteCard.getByRole('button', { name: '打开成果 · 长文本 · v1', exact: true }));
    await page.getByRole('menuitem', { name: '预览或保存共享文件', exact: true }).click();
    await dialog.locator('pre').waitFor();
    await dialog.evaluate(d => {
      if (d.scrollHeight <= d.clientHeight) throw Error('expected scrollable preview dialog');
      const rect = d.getBoundingClientRect();
      const sx = Math.min(rect.right, rect.left + d.clientWidth + Math.max(0, (rect.width - d.clientWidth) / 2));
      const sy = rect.top + 40;
      d.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: sx, clientY: sy }));
      d.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: sx, clientY: sy }));
    });
    assert.equal(await dialog.count(), 1);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });

    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await page.setViewportSize({ width: 400, height: 900 });
    assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  });
  await setup({ width: 1160, delegatedFeedback: true, feedbackDecisions: true, blocked: true });
  await test('attention list rows and detail cards display compact submittedAt with tooltip and no overflow across widths', async () => {
    const year = new Date().getFullYear();
    const pad = n => String(n).padStart(2, '0');
    const localIso = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0).toISOString();
    const expectedSameYear = (m, d, hh, mm) => `${pad(m)}-${pad(d)} ${pad(hh)}:${pad(mm)}`;
    const expectedCrossYear = (y, m, d, hh, mm) => `${y}-${pad(m)}-${pad(d)} ${pad(hh)}:${pad(mm)}`;
    const tAccOld = localIso(year, 1, 15, 8, 5);
    const tAccNew = localIso(year, 1, 16, 14, 30);
    const tDecPlain = localIso(year - 1, 11, 2, 9, 45);
    const tDecComic = localIso(year, 1, 17, 16, 20);
    const tBlocked = localIso(year, 1, 18, 11, 15);
    const tRemoteAcc = localIso(year, 1, 19, 13, 40);
    const tRemoteDec = localIso(year, 1, 19, 15, 50);
    const tRemoteBlocked = localIso(year, 1, 20, 7, 25);
    await page.evaluate(({ tAccOld, tAccNew, tDecPlain, tDecComic, tBlocked, tRemoteAcc, tRemoteDec, tRemoteBlocked }) => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=';
      fixture.live.agents = [];
      fixture.emitAgents();
      fixture.project.ref.name = '超长项目名称用于验证窄栏提交时间不被截断且无横向溢出';
      const rev = fixture.project.tasks[0];
      rev.updatedAt = tAccOld;
      rev.acceptance[0].submittedAt = tAccOld;
      rev.acceptance[1].submittedAt = tAccNew;
      const decPlain = fixture.project.tasks.find(t => t.id === 'd1');
      decPlain.decisions[0].presentedAt = tDecPlain;
      fixture.project.tasks.push({
        ...structuredClone(decPlain), id: 'd-comic', title: '漫画决定',
        decisions: [{ id: 'dc-1', question: '带图决定问题', summaryImage: '/example/comics/dc.png', options: ['图甲', '图乙'], presentationRevision: 1, presentedAt: tDecComic, history: [] }]
      });
      fixture.previewFiles = { 'summary:decision:dc-1': { name: 'dc.png', type: 'image/png', data: png } };
      const blk = fixture.project.tasks.find(t => t.id === 'blocked');
      blk.submittedAt = tBlocked;

      const peerUpProject = fixture.links.peers[0].report.projects[0];
      peerUpProject.feedback.tasks[0].acceptance[0].submittedAt = tRemoteAcc;
      peerUpProject.feedback.tasks[0].updatedAt = tAccOld;
      peerUpProject.feedback.tasks[1].decisions[0].presentedAt = tRemoteDec;
      peerUpProject.feedback.tasks.push({
        id: 'remote-blk', title: '对方受阻任务', phase: 'blocked', blockedRevision: 1, progress: '等待对端授权',
        submittedAt: tRemoteBlocked, decisions: [], acceptance: [], artifacts: []
      });
      fixture.project.revision++;
      fixture.emit();
    }, { tAccOld, tAccNew, tDecPlain, tDecComic, tBlocked, tRemoteAcc, tRemoteDec, tRemoteBlocked });

    const assertRowTime = async (title, expectedText) => {
      const btn = row(title);
      await btn.waitFor();
      assert.equal(await btn.getAttribute('aria-label'), title);
      assert.equal((await btn.getAttribute('aria-description')).includes(expectedText), true);
      const time = btn.locator('time.item-time');
      assert.equal(await time.innerText(), expectedText);
      assert.match(await time.getAttribute('title'), /^提交于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
      assert.equal(await time.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().height < 24), true);
    };
    await assertRowTime('页面交付', expectedSameYear(1, 16, 14, 30));
    await assertRowTime('设计决定', expectedCrossYear(year - 1, 11, 2, 9, 45));
    await assertRowTime('漫画决定', expectedSameYear(1, 17, 16, 20));
    await assertRowTime('等待补建', expectedSameYear(1, 18, 11, 15));
    await assertRowTime('对方页面交付', expectedSameYear(1, 19, 13, 40));
    await assertRowTime('对方设计决定', expectedSameYear(1, 19, 15, 50));
    await assertRowTime('对方受阻任务', expectedSameYear(1, 20, 7, 25));

    const revBody = await openReview('页面交付');
    const revCard1 = revBody.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a1', exact: true }) });
    const revCard2 = revBody.locator('.card').filter({ has: page.getByRole('heading', { name: '成果 a2', exact: true }) });
    assert.equal(await revCard1.locator('time.card-time').innerText(), `提交于 ${expectedSameYear(1, 15, 8, 5)}`);
    assert.equal(await revCard2.locator('time.card-time').innerText(), `提交于 ${expectedSameYear(1, 16, 14, 30)}`);
    assert.match(await revCard2.locator('time.card-time').getAttribute('title'), /^提交于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    await row('设计决定').click();
    const decPlainCard = currentLayer().locator('.card').filter({ has: page.getByRole('heading', { name: '采用哪个方案？' }) });
    await decPlainCard.waitFor();
    assert.equal(await decPlainCard.locator('time.card-time').innerText(), `提交于 ${expectedCrossYear(year - 1, 11, 2, 9, 45)}`);

    await row('漫画决定').click();
    const decComicCard = currentLayer().locator('.card').filter({ has: page.getByRole('radio', { name: '图甲', exact: true }) });
    await decComicCard.locator('.summary-image-wrap img.summary-image-img').waitFor();
    assert.equal(await decComicCard.locator('time.card-time').innerText(), `提交于 ${expectedSameYear(1, 17, 16, 20)}`);

    await row('等待补建').click();
    const blkCard = currentLayer().locator('.card').filter({ has: page.getByRole('textbox', { name: '受阻备注' }) });
    await blkCard.waitFor();
    assert.equal(await blkCard.locator('time.card-time').innerText(), `提交于 ${expectedSameYear(1, 18, 11, 15)}`);

    await row('对方受阻任务').click();
    const remoteBlkCard = currentLayer().locator('.card').filter({ hasText: '等待对端授权' });
    await remoteBlkCard.waitFor();
    assert.equal(await remoteBlkCard.locator('time.card-time').innerText(), `提交于 ${expectedSameYear(1, 20, 7, 25)}`);

    assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
    assert.equal(await currentLayer().evaluate(e => e.scrollWidth <= e.clientWidth), true);
    await page.setViewportSize({ width: 400, height: 900 });
    assert.equal(await page.locator('.home-layer').evaluate(e => e.scrollWidth <= e.clientWidth), true);
  });
  await setup({ width: 1040, delegatedFeedback: true, peerProjectPage: true });
  await test('detail page auto-returns once cleared across remote lagging sync, retry recovery, and inbox task-details while keeping partial/failed pages open', async () => {
    // 1. Remote review with 2 items and lagging peer report: partial submit stays on detail, last submit auto-returns.
    await page.evaluate(() => {
      fixture.freezeRemoteReport = true;
      const task = fixture.links.peers[0].report.projects[0].feedback.tasks[0];
      task.acceptance.push({ ...task.acceptance[0], id: 'remote-b', title: '对方成果 b', fingerprint: 'version-1-remote-b' });
      fixture.emit();
    });
    await row('对方页面交付').click();
    await currentLayer().getByRole('heading', { name: '对方成果 b', exact: true }).waitFor();
    await currentLayer().getByRole('button', { name: '通过', exact: true }).first().click();
    await currentLayer().getByRole('button', { name: '提交', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    await page.waitForTimeout(850);
    // Still 1 item remaining -> detail pane stays open with only the remaining item.
    assert.equal(await page.locator('.wide-pane').isVisible(), true);
    assert.equal(await currentLayer().getByRole('heading', { name: '对方成果 a', exact: true }).count(), 0);
    assert.equal(await currentLayer().getByRole('heading', { name: '对方成果 b', exact: true }).count(), 1);
    await currentLayer().getByRole('button', { name: '通过', exact: true }).click();
    await currentLayer().getByRole('button', { name: '提交', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });

    // 2. Remote decision failure keeps detail open with retry; succeeding via retry auto-returns.
    await row('对方设计决定').click();
    await currentLayer().getByRole('radio', { name: '浅色', exact: true }).check();
    await page.evaluate(() => { fixture.linkTimeout = true; });
    await currentLayer().getByRole('button', { name: '提交', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: '连接超时' }).waitFor();
    assert.equal(await page.locator('.wide-pane').isVisible(), true);
    await retrySubmission().waitFor();
    await page.evaluate(() => { fixture.linkTimeout = false; });
    await retrySubmission().click();
    await page.getByRole('status').filter({ hasText: '已提交 1 条' }).waitFor();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });

    // 3. Local inbox -> 任务详情 -> clearing all pending items auto-returns to home list.
    await row('页面交付').click();
    await currentLayer().getByRole('button', { name: '这 2 项全部通过', exact: true }).click();
    await currentLayer().getByRole('button', { name: '任务详情', exact: true }).click();
    await currentLayer().getByRole('heading', { name: '进展' }).waitFor();
    assert.equal(await currentLayer().locator('[data-feedback-project]').count(), 0);
    await dock().getByRole('button', { name: '提交 2 条', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已提交 2 条' }).waitFor();
    await page.locator('.wide-pane').waitFor({ state: 'hidden' });
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(JSON.stringify({ checks: results.length, errors, externalRequests: external, results }));
} finally { await browser.close(); server.close(); }
