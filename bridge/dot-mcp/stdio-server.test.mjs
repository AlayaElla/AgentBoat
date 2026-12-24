import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createNoBufferProxy } from './no-buffer-proxy.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHandler, formatWorkspaceOverviewForVoice } from './stdio-server.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dot-mcp-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, auditFile: path.join(dir, 'audit.jsonl') };
}

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const call = args => rpc(1, 'tools/call', { name: 'workspace_overview', arguments: args });
const overview = {
  projects: [{ id: 'p1', name: 'AgentBoat', counts: { working: 2 }, revision: 1, bound: true },
    { id: 'p2', name: '桌面', counts: {} }],
  attention: ['decision', 'review', 'rework', 'blocked', 'decision'].map((kind, i) => ({
    kind, projectId: i ? 'p2' : 'p1', taskId: 'private-id', title: '**试用**',
    summary: '## 请确认 **语音**\n\n`方案` [说明](https://example.invalid/private) ' + '简报'.repeat(30),
  })),
  questions: [{ body: 'private-mail' }],
};
const links = {
  name: '家里', peers: [
    { name: 'Mac', status: 'connected', endpoint: 'private-endpoint', report: { projects: [
      { name: '产品', pending: 1, tasks: [{ title: '## 看**版本**', state: 'review' }, { title: '后台', state: 'working' }] },
      { name: '研发', pending: 2 },
    ] } },
    { name: '公司电脑', status: 'offline', report: { projects: [{ pending: 99 }] } },
    { name: '未配对', status: 'pending' },
  ],
};

async function runChild(t, frames, profile) {
  const { dir, auditFile } = fixture(t);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'stdio-server.mjs')], {
    env: { ...process.env, DOT_MCP_AUDIT_FILE: auditFile, ORCA_USER_DATA_PATH: profile ?? dir },
    windowsHide: true, timeout: 10000,
  });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const input = frames.map(f => typeof f === 'string' ? f : JSON.stringify(f)).join('\r\n') + '\n';
  child.stdin.write(input.slice(0, 5));
  child.stdin.end(input.slice(5));
  assert.equal(await closed, 0, err);
  assert.equal(err, '');
  assert.ok(out.endsWith('\n'));
  return out.trimEnd().split('\n').map(line => JSON.parse(line));
}

test('真实 stdio 帧协商版本，通知静默，ping 和唯一只读工具清单', async t => {
  const frames = await runChild(t, [
    rpc(0, 'initialize', { protocolVersion: '2025-06-18' }),
    rpc(undefined, 'notifications/initialized'), rpc(1, 'ping'), rpc('工具', 'tools/list'),
  ]);
  assert.deepEqual(frames.map(f => f.id), [0, 1, '工具']);
  assert.ok(frames.every(f => f.jsonrpc === '2.0'));
  assert.equal(frames[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(frames[0].result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(frames[1].result, {});
  const { tools } = frames[2].result;
  assert.deepEqual(tools.map(t => t.name), ['workspace_overview']);
  assert.deepEqual(tools[0].annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(tools[0].inputSchema.properties.includePeers.type, 'boolean');
});

test('兼容旧版协商，未知版本回退到 2025-06-18', async t => {
  const handle = createHandler(fixture(t));
  for (const protocolVersion of ['2024-11-05', '2025-03-26', 'unknown']) {
    const { result } = await handle(rpc(1, 'initialize', { protocolVersion }));
    assert.equal(result.protocolVersion, protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion);
  }
});

test('超长行、坏 JSON 和无效请求不影响下一帧', async t => {
  const frames = await runChild(t, ['x'.repeat(70000), '{', null, rpc(5, 'ping')]);
  assert.deepEqual(frames.map(f => f.error?.code), [-32600, -32700, -32600, undefined]);
  assert.equal(frames[3].id, 5);
});

test('真实子进程经 installedRequest 只读调用两个固定接口，按实际嵌套回执生成口播', async t => {
  const { dir } = fixture(t);
  const calls = [];
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { name, input } = JSON.parse(body);
    calls.push([name, input]);
    res.end(JSON.stringify({ ok: true, result: { pluginKey: 'alayaella.agentboat', name,
      result: name === 'workspace.links' ? links : overview } }));
  });
  await new Promise((resolve, reject) => fake.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => fake.close());
  const plugin = path.join(dir, 'plugins-data', 'alayaella.agentboat');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(path.join(plugin, 'cli-endpoint.json'), JSON.stringify({ port: fake.address().port, token: 'a'.repeat(64) }));
  const [{ result }] = await runChild(t, [call({})], dir);
  assert.deepEqual(calls.sort(), [['workspace.links', { operation: 'read' }], ['workspace.overview.brief', {}]]);
  const data = result.structuredContent;
  assert.deepEqual(result.content, [{ type: 'text', text: data.voiceSummary }]);
  assert.match(data.voiceSummary, /待决定2项.*待验收1项.*需返修1项.*受阻1项.*AgentBoat.*Mac在线.*3项.*公司电脑离线/);
  assert.doesNotMatch(JSON.stringify(data), /[#*`]|https?:|private-|未配对|99项/);
  assert.deepEqual(data.counts, { decision: 2, review: 1, rework: 1, blocked: 1 });
  assert.deepEqual(data.workingProjects, ['AgentBoat']);
  assert.equal(data.localWorkspace, '家里');
  assert.equal(data.attention[0].projectName, 'AgentBoat');
  assert.match(data.attention[0].summary, /请确认 语音 方案 说明/);
  assert.ok(Array.from(data.attention[0].summary).length <= 48);
  assert.deepEqual(data.peers, [
    { name: 'Mac', status: 'connected', pending: 3, titles: ['看版本'] },
    { name: '公司电脑', status: 'offline', pending: null, titles: [] },
  ]);
});

test('未知方法、写入工具、非法参数和通知均不会触及工作间', async t => {
  let calls = 0;
  const handle = createHandler({ ...fixture(t), requestBridge: () => { calls++; } });
  assert.equal((await handle(rpc(1, 'workspace.links'))).error.code, -32601);
  for (const frame of [rpc(2, 'tools/call', { name: 'shell' }), call({ operation: 'send' }),
    call({ includePeers: 'false' }), call(null), call([])]) {
    assert.equal((await handle(frame)).error.code, -32602);
  }
  assert.equal(await handle({ jsonrpc: '2.0', method: 'tools/call', params: call({}).params }), undefined);
  assert.equal(calls, 0);
});

test('includePeers=false 只查询本机', async t => {
  const names = [];
  const handle = createHandler({ ...fixture(t), requestBridge: name => { names.push(name); return overview; } });
  const { result } = await handle(call({ includePeers: false }));
  assert.deepEqual(names, ['workspace.overview.brief']);
  assert.deepEqual(result.structuredContent.peers, []);
  assert.doesNotMatch(result.content[0].text, /对端/);
});

test('对端异常时保留本机结果并明确提示，未收到报告的在线对端不报零', async t => {
  const handle = createHandler({ ...fixture(t), requestBridge: async name => {
    if (name === 'workspace.links') throw Error('private-failure');
    return overview;
  } });
  const { result } = await handle(call());
  assert.ok(!result.isError);
  assert.match(result.content[0].text, /AgentBoat.*对端查询失败/);
  assert.deepEqual(result.structuredContent.peers, []);
  const data = formatWorkspaceOverviewForVoice({ projects: [], attention: [] }, { peers: [{ name: 'Mac', status: 'connected' }] });
  assert.match(data.voiceSummary, /暂无待处理事项.*待处理数未知/);
});

test('面板未打开时仅返回可操作的中文提示', async t => {
  const [{ result }] = await runChild(t, [call({})]);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Orca 工作间面板已打开/);
});

test('审计轮转，只记固定字段，不记录令牌、输入、异常或工作间数据', async t => {
  const { auditFile } = fixture(t);
  writeFileSync(auditFile, ' '.repeat(5 * 1024 * 1024), { mode: 0o600 });
  const handle = createHandler({ auditFile, requestBridge: () => { throw Error('private-exception'); } });
  await handle(rpc('private-id', 'tools/call', { name: 'private-tool', arguments: { token: 'private-token' } }));
  await handle(call());
  assert.equal(statSync(auditFile + '.1').size, 5 * 1024 * 1024);
  if (process.platform !== 'win32') assert.equal(statSync(auditFile).mode & 0o777, 0o600);
  const raw = readFileSync(auditFile, 'utf8');
  assert.doesNotMatch(raw, /private|Authorization|access_token|refresh_token/i);
  const events = raw.trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual(events.map(e => e.errorCode), [-32602, 'overview_unavailable']);
  assert.equal(events[1].tool, 'workspace_overview');
  assert.deepEqual(Object.keys(events[0]).sort(), ['durationMs', 'errorCode', 'event', 'ok', 'tool', 'ts']);
});

async function serveRelay(t, handler) {
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    return server.address().port;
  }
  const upstreamPort = await listen(createServer(handler));
  return 'http://127.0.0.1:' + await listen(createNoBufferProxy(upstreamPort));
}

test('DSM 透传 401、OAuth 发现和重定向，保留挑战与多个 Cookie', async t => {
  const origin = 'https://mcp.alaya.myds.me:29543';
  const challenge = 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"';
  const base = await serveRelay(t, (req, res) => {
    if (req.url === '/mcp') return res.writeHead(401, { 'WWW-Authenticate': challenge }).end('unauthorized');
    if (req.url === '/.well-known/oauth-protected-resource/mcp')
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ resource: origin + '/mcp' }));
    res.writeHead(302, { Location: '/.auth/login?rd=%2Fmcp', 'Set-Cookie': ['a=1; HttpOnly', 'b=2; Secure'] }).end();
  });
  const denied = await fetch(base + '/mcp', { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'), challenge);
  assert.equal(denied.headers.get('x-accel-buffering'), 'no');
  assert.equal(await denied.text(), 'unauthorized');
  const discovery = await fetch(base + '/.well-known/oauth-protected-resource/mcp');
  assert.equal(discovery.headers.has('x-accel-buffering'), false);
  assert.deepEqual(await discovery.json(), { resource: origin + '/mcp' });
  const login = await fetch(base + '/.idp/auth', { redirect: 'manual' });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), '/.auth/login?rd=%2Fmcp');
  assert.deepEqual(login.headers.getSetCookie(), ['a=1; HttpOnly', 'b=2; Secure']);
});

test('透传查询串、请求体、认证、转发头和 MCP 会话头，支持 DELETE', async t => {
  const base = await serveRelay(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'Mcp-Session-Id': 'abc', 'X-Accel-Buffering': 'yes' });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
  });
  const headers = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mcp.alaya.myds.me:29543',
    'x-forwarded-for': '192.0.2.1', authorization: 'Bearer fixture', 'mcp-session-id': 'abc' };
  async function* payload() { yield 'pay'; yield 'load'; }
  const response = await fetch(base + '/mcp?q=%2F', { method: 'DELETE', headers, body: payload(), duplex: 'half' });
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('mcp-session-id'), 'abc');
  const echoed = await response.json();
  assert.equal(echoed.method, 'DELETE');
  assert.equal(echoed.url, '/mcp?q=%2F');
  assert.equal(echoed.body, 'payload');
  for (const [name, value] of Object.entries(headers)) assert.equal(echoed.headers[name], value);
});

test('SSE 首块在上游结束前到达，客户端断开后上游也关闭', { timeout: 5000 }, async t => {
  let stream, closed;
  const base = await serveRelay(t, (_req, res) => {
    stream = res;
    closed = once(res, 'close');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': first\n\n');
  });
  const response = await fetch(base + '/mcp', { headers: { Accept: 'text/event-stream' } });
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  const next = async () => Buffer.from((await reader.read()).value).toString();
  assert.equal(await next(), ': first\n\n');
  stream.write('data: next\n\n');
  assert.equal(await next(), 'data: next\n\n');
  await reader.cancel();
  await closed;
});

function dryRun(t, args, env = {}, success = true) {
  const { dir } = fixture(t);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(import.meta.dirname, 'start-bridge.ps1'), '-DryRun', ...args], {
    cwd: dir, windowsHide: true, timeout: 20000, encoding: 'utf8',
    env: { ...process.env, USERPROFILE: dir, PSModuleAnalysisCachePath: path.join(dir, 'ModuleAnalysisCache'),
      EXTERNAL_URL: '', DOT_MCP_LISTEN_HOST: '', ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status === 0, success, result.stderr);
  assert.equal(existsSync(path.join(dir, '.agentboat')), false);
  assert.doesNotMatch(result.stdout + result.stderr, /private-password|--password\b/);
  return result.stdout;
}

test('Windows DryRun 默认只绑定回环，兼容 PublicUrl，安装预览不下载、不泄露口令', t => {
  const output = dryRun(t, ['-PublicUrl', 'https://alaya.myds.me/', '-InstallProxy', '-Password', 'private-password']);
  assert.match(output, /v2\.11\.5\/mcp-auth-proxy-windows-amd64\.exe/);
  assert.match(output, /Node listener 127\.0\.0\.1:18765 -> mcp-auth-proxy --listen 127\.0\.0\.1:<auto>/);
  assert.match(output, /no-buffer-proxy\.mjs" 127\.0\.0\.1 18765 .*--no-auto-tls --external-url https:\/\/alaya\.myds\.me /);
  assert.match(output, / -- ".*node\.exe" ".*stdio-server\.mjs"/i);
  assert.doesNotMatch(output, /0\.0\.0\.0|funnel|supergateway|--no-tls/);
});

test('Windows DryRun 读取 NAS 地址环境变量，显式参数优先', t => {
  const env = { EXTERNAL_URL: 'https://alaya.myds.me:12345', DOT_MCP_LISTEN_HOST: '100.86.200.99' };
  assert.match(dryRun(t, ['-Port', '18900'], env), /no-buffer-proxy\.mjs" 100\.86\.200\.99 18900 .*--external-url https:\/\/alaya\.myds\.me:12345 /);
  assert.match(dryRun(t, ['-ExternalUrl', 'https://example.invalid', '-ListenHost', '127.0.0.1'], env),
    /no-buffer-proxy\.mjs" 127\.0\.0\.1 18765 .*--external-url https:\/\/example\.invalid /);
});

test('Windows DryRun 允许 RFC1918 的三段私网和 172.31 上边界', t => {
  for (const host of ['192.168.49.9', '10.0.0.5', '172.16.0.1', '172.31.255.254']) {
    const output = dryRun(t, ['-ListenHost', host, '-ExternalUrl', 'https://mcp.alaya.myds.me:29543']);
    assert.ok(output.includes('Node listener ' + host + ':18765'));
    assert.ok(output.includes('--listen 127.0.0.1:<auto>'));
  }
});

test('Windows DryRun 拒绝通配网卡、公网地址和带路径的外部地址', t => {
  for (const host of ['0.0.0.0', '8.8.8.8', '172.32.0.1', '172.15.255.255'])
    dryRun(t, ['-ListenHost', host, '-ExternalUrl', 'https://example.invalid'], {}, false);
  dryRun(t, ['-ExternalUrl', 'https://example.invalid/mcp'], {}, false);
});
