import { createHmac } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { Readable } from 'node:stream';
import { request as httpRequest } from 'node:http';
import { linkSync, lstatSync, readdirSync, symlinkSync, utimesSync } from 'node:fs';
import { cleanupMedia, ingestInboundImage, mediaSettings, previewLimit, publishOutboxImage } from './media-store.mjs';
import { inlineLimit } from './inline-images.mjs';
import { projectRead, taskRead } from '../../coordinator/src/cli-projection.mjs';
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
  return { dir, home: dir, env: {}, auditFile: path.join(dir, 'audit.jsonl') };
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

async function runChild(t, frames, profile, extraEnv = {}) {
  const { dir, auditFile } = fixture(t);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'stdio-server.mjs')], {
    env: { ...process.env, DOT_MCP_ALLOWED_PEERS: "", DOT_MCP_CONFIG_FILE: "", USERPROFILE: dir, HOME: dir, DOT_MCP_AUDIT_FILE: auditFile, ORCA_USER_DATA_PATH: profile ?? dir, ...extraEnv },
    cwd: profile ?? dir,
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

test('真实 stdio 帧协商版本，通知静默，ping 和十一项工具清单', async t => {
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
  assert.deepEqual(tools.map(t => t.name), ['workspace_overview', 'project_read', 'links_read', 'get_image', 'read_artifact', 'inspect_media', 'read_agent_replies',
    'send_to_workspace_agent', 'send_to_project', 'send_to_peer', 'submit_feedback']);
  for (const [i, tool] of tools.entries()) {
    assert.deepEqual(tool.annotations, { readOnlyHint: i < 7, destructiveHint: false, idempotentHint: i < 7, openWorldHint: false });
    assert.deepEqual(tool._meta, i >= 7 && i < 10 ? { 'openai/fileParams': ['image'] } : undefined);
    if (tool._meta) {
      const fields = tool.inputSchema.properties;
      assert.match(fields.image.description, /download_url.*无需.*imageBase64/);
      assert.match(fields.imageBase64.description, /纯 Base64.*不可与 image 同时传/);
      assert.match(fields.imageMimeType.description, /可选.*imageBase64/);
      assert.match(fields.imageFileName.description, /不参与落盘路径.*imageBase64/);
    }
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(tools[0].annotations, {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  });
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(tools[0].inputSchema.properties.includePeers.type, 'boolean');
});

test('兼容旧版协商，未知版本回退到 2025-06-18', async t => {
  const handle = createHandler({ ...fixture(t), requestBridge: async () => { throw Error('offline'); } });
  for (const protocolVersion of ['2024-11-05', '2025-03-26', 'unknown']) {
    const { result } = await handle(rpc(1, 'initialize', { protocolVersion }));
    assert.equal(result.protocolVersion, protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion);
  }
});

test('超长行、坏 JSON 和无效请求不影响下一帧', async t => {
  const frames = await runChild(t, ['x'.repeat(21 * 1024 ** 2 + 1), '{', null, rpc(5, 'ping')]);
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
  const { auditFile, home } = fixture(t);
  writeFileSync(auditFile, ' '.repeat(5 * 1024 * 1024), { mode: 0o600 });
  const handle = createHandler({ auditFile, home, env: {}, requestBridge: () => { throw Error('private-exception'); } });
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

async function serveRelay(t, handler, media) {
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    return server.address().port;
  }
  const upstreamPort = await listen(createServer(handler));
  return 'http://127.0.0.1:' + await listen(createNoBufferProxy(upstreamPort, media));
}

test('反代透传 401、OAuth 发现和重定向，保留挑战与多个 Cookie', async t => {
  const origin = 'https://mcp.funnel.invalid:29543';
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
  const headers = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mcp.funnel.invalid:29543',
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

function dryRun(t, args, env = {}, success = true, script = 'start-bridge.ps1') {
  const { dir } = fixture(t);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(import.meta.dirname, script), '-DryRun', ...(script.startsWith('uninstall') ? [] : ['-Port', '0']), ...args], {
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
  const output = dryRun(t, ['-PublicUrl', 'https://funnel.invalid/', '-InstallProxy', '-Password', 'private-password']);
  assert.match(output, /v2\.11\.5\/mcp-auth-proxy-windows-amd64\.exe/);
  assert.match(output, /Node listener 127\.0\.0\.1:0 -> mcp-auth-proxy --listen 127\.0\.0\.1:<auto>/);
  assert.match(output, /no-buffer-proxy\.mjs" 127\.0\.0\.1 0 .*--no-auto-tls --external-url https:\/\/funnel\.invalid /);
  assert.match(output, / -- http:\/\/127\.0\.0\.1:<backend> \(http-server\.mjs\)/);
  assert.doesNotMatch(output, /stdio-server|PROXY_BEARER_TOKEN/);
  assert.doesNotMatch(output, /0\.0\.0\.0|tailscale funnel|supergateway|--no-tls/);
});

test('Windows DryRun 读取外部地址环境变量，显式参数优先', t => {
  const env = { EXTERNAL_URL: 'https://funnel.invalid:12345', DOT_MCP_LISTEN_HOST: '100.86.200.99' };
  assert.match(dryRun(t, [], env), /no-buffer-proxy\.mjs" 100\.86\.200\.99 0 .*--external-url https:\/\/funnel\.invalid:12345 /);
  assert.match(dryRun(t, ['-ExternalUrl', 'https://example.invalid', '-ListenHost', '127.0.0.1'], env),
    /no-buffer-proxy\.mjs" 127\.0\.0\.1 0 .*--external-url https:\/\/example\.invalid /);
});

test('Windows DryRun 允许 RFC1918 的三段私网和 172.31 上边界', t => {
  for (const host of ['192.168.49.9', '10.0.0.5', '172.16.0.1', '172.31.255.254']) {
    const output = dryRun(t, ['-ListenHost', host, '-ExternalUrl', 'https://mcp.funnel.invalid:29543']);
    assert.ok(output.includes('Node listener ' + host + ':0'));
    assert.ok(output.includes('--listen 127.0.0.1:<auto>'));
  }
});

test('Windows DryRun 拒绝通配网卡、公网地址和带路径的外部地址', t => {
  for (const host of ['0.0.0.0', '8.8.8.8', '172.32.0.1', '172.15.255.255'])
    dryRun(t, ['-ListenHost', host, '-ExternalUrl', 'https://example.invalid'], {}, false);
  dryRun(t, ['-ExternalUrl', 'https://example.invalid/mcp'], {}, false);
});

test('自启与卸载只预演，不写用户目录，保留隐藏启动和撤销授权选项', t => {
  const outbox = path.join(fixture(t).dir, 'custom-outbox');
  const output = dryRun(t, ['-AllowedPeers', 'Mac'], { DOT_MCP_OUTBOX_DIR: outbox, DOT_MCP_EVENTS_POLL_MS: '3234',
    DOT_MCP_FFMPEG_BIN: 'tool ffmpeg', DOT_MCP_PYTHON_BIN: 'tool python' }, true, 'install-autostart.ps1');
  const encoded = output.match(/FromBase64String\('([^']+)'\)/)[1];
  const config = JSON.parse(Buffer.from(encoded, 'base64').toString());
  assert.equal(config.DOT_MCP_PYTHON_BIN, 'tool python');
  assert.equal(config.DOT_MCP_FFMPEG_BIN, 'tool ffmpeg');
  assert.equal(JSON.parse(Buffer.from(encoded, 'base64').toString()).Outbox, outbox);
  assert.equal(JSON.parse(Buffer.from(encoded, 'base64').toString()).DOT_MCP_EVENTS_POLL_MS, '3234');
  assert.match(output, /\$env:DOT_MCP_OUTBOX_DIR = \$config\.Outbox/);
  assert.match(output, /AgentBoatDotMcpBridge.*AtLogOn/);
  assert.match(output, /dot-mcp-autostart\.ps1.*dot-mcp-bridge\.log/);
  assert.match(output, /conhost\.exe --headless .*powershell\.exe.*WindowStyle Hidden.*-File .*dot-mcp-autostart\.ps1/i);
  assert.match(output, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\) -MultipleInstances IgnoreNew/);
  assert.match(output, /AllowedPeers: Mac/);
  assert.match(output, /-Background \*>> \$log/);
  const removed = dryRun(t, ['-StopBridge'], {}, true, 'uninstall-autostart.ps1');
  assert.match(removed, /Unregister-ScheduledTask.*dot-mcp-autostart\.ps1\r?\nStop verified/);
  assert.doesNotMatch(output + removed, /wscript|\.vbs|encodedcommand/i);
  assert.match(dryRun(t, ['-ResetAuth']), /Archive .*dot-mcp-proxy.*reset OAuth/);
  assert.match(dryRun(t, ['-RotatePassword']), /Rotate login credential/);
});

test('macOS 启动和 launchd 安装卸载离线预演，XML 转义，目录不落盘', t => {
  const { dir } = fixture(t);
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/bash';
  const scripts = ['start-bridge', 'install-autostart-macos', 'uninstall-autostart-macos'];
  // Windows checkouts may use core.autocrlf. Exercise the LF content a Mac checkout receives.
  for (const script of scripts) {
    const source = readFileSync(path.join(import.meta.dirname, script + '.sh'), 'utf8');
    writeFileSync(path.join(dir, script + '.sh'), source.replaceAll('\r\n', '\n'));
  }
  for (const script of scripts) {
    const args = script.startsWith('uninstall') ? [] : ['--port', '0', '--allowed-peers', 'Mac&A'];
    const r = spawnSync(bash, [script + '.sh', '--dry-run', ...args], {
      cwd: dir, env: { ...process.env, HOME: dir, EXTERNAL_URL: '', DOT_MCP_LISTEN_HOST: '',
        DOT_MCP_EVENTS_POLL_MS: '3234', DOT_MCP_OUTBOX_DIR: path.join(dir, 'custom-outbox'),
        DOT_MCP_FFMPEG_BIN: 'tool ffmpeg', DOT_MCP_PYTHON_BIN: 'tool python' },
      windowsHide: true, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(r.status, 0, r.stderr);
    if (script === 'start-bridge') assert.match(r.stdout, /v2.11.5\/mcp-auth-proxy-darwin-(arm64|amd64) sha256 [a-f0-9]{64}/);
    if (script.startsWith('install')) {
      assert.match(r.stdout, /alayamac-mini\.taila6e9ad\.ts\.net/);
      assert.match(r.stdout, /Mac&amp;A/);
      assert.match(r.stdout, /DOT_MCP_EVENTS_POLL_MS.*3234/);
      assert.match(r.stdout, /DOT_MCP_FFMPEG_BIN.*tool ffmpeg/);
      assert.match(r.stdout, /DOT_MCP_PYTHON_BIN.*tool python/);
      assert.match(r.stdout, /http-server\.mjs/);
      assert.match(r.stdout, /DOT_MCP_OUTBOX_DIR.*custom-outbox/);
      assert.match(r.stdout, /RunAtLoad<\/key><true\/>[\s\S]*KeepAlive<\/key><true\/>[\s\S]*agentboat-dot-mcp.log/);
    }
    if (script.startsWith('uninstall')) assert.match(r.stdout, /launchctl bootout .*com.agentboat.dot-mcp/);
    assert.equal(existsSync(path.join(dir, '.agentboat')), false);
    assert.equal(existsSync(path.join(dir, 'Library')), false);
  }
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZEAAAAASUVORK5CYII=', 'base64');
const imageBase64 = png.toString('base64');
const jpg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const task = {
  id: 't', title: '测试任务', phase: 'ready', progress: '已完成开发', executions: [],
  decisions: [{ id: 'd', question: '颜色？', options: ['黄', '绿'], summaryImage: 'private/d.jpg' }],
  acceptance: [{ id: 'a', status: 'pending', title: '新功能', revision: 4, details: '说明', artifactIds: ['f'], summaryImage: 'private/a.png' },
    { id: 'r', title: '旧功能', status: 'changes_requested', revision: 1, artifactIds: [], history: [{ note: '改字' }] }],
  artifacts: [{ id: 'f', label: '设计', version: 'v2', url: 'private/a.png' },
    { id: 'url', label: '远程', version: 'v3', url: 'https://example.invalid/b.png' }],
};
const blocked = { ...task, id: 'b', phase: 'blocked', blockedRevision: 7, acceptance: [], decisions: [], artifacts: [] };
const project = { ref: { id: 'p1', name: 'AgentBoat' }, tasks: [task, blocked], revision: 9, events: [] };
const peer = { id: 'mac', name: 'Mac', status: 'connected', delegateFeedback: false,
  report: { mainAgent: { title: '天才管家小章' }, projects: [
    { id: 'p1', name: 'AgentBoat', pending: 2, feedback: { revision: 17, tasks: [task, blocked] } },
    { id: 'locked', name: '未授权', pending: 0 },
  ] }, recentMessages: [{ requestId: 'recent', at: '2026-01-01', state: 'received', files: [{ name: '小章.png' }] }] };
const friend = { ...peer, name: '朋友', id: 'hidden' };
const feedbackArgs = { taskId: 't', itemId: 'a', projectId: 'p1', kind: 'acceptance', result: 'passed', confirmText: '我验收通过' };
const inboundMail = p => ({ from_handle: 'plugin:alayaella.agentboat', run_id: 'run_workspace', to_handle: 'run:run_workspace',
  subject: '来自工作间「' + p.name + '」的主 agent', body: '回复用 links-send，id 填 ' + p.id + '。\n\n' + p.name +
    '的正文\n\n附件（不执行、不自动打开）：\n- 展示.png · 120 字节 · image/png\n  private/path', created_at: '2026-01-02' });

function setup(t, options = {}) {
  const f = fixture(t);
  const env = { DOT_MCP_EXTERNAL_URL: 'https://bridge.invalid', DOT_MCP_MEDIA_KEY: 'b'.repeat(64), ...options.env };
  const calls = [], cli = [];
  const media = mediaSettings(env, f.dir);
  const handle = createHandler({ ...f, env, media, requestBridge: async (name, input) => {
    calls.push([name, input]);
    const custom = options.request?.(name, input);
    if (custom !== undefined) return custom;
    switch (name) {
      case 'workspace.overview.brief': return overview;
      case 'workspace.agent': return { runId: 'run_workspace', session: { title: '小二' } };
      case 'workspace.links': return { name: '本地', peers: [peer, friend] };
      case 'project.agent.read': return input.taskId ? taskRead(project, project.tasks.find(t => t.id === input.taskId)) : projectRead(project);
      case 'workspace.message.receipt': return { nativeMail: { messageId: 'native' }, queued: false };
      case 'workspace.linkFeedback': return { state: 'submitted' };
      case 'project.feedback': return { revision: 10 };
      default: throw Error('unexpected');
    }
  }, orca: async (args, body) => {
    cli.push([args, body]);
    const custom = options.orca?.(args, body, f.dir);
    if (custom !== undefined) return custom;
    if (args[1] === 'send') return { message: { id: 'msg_sent' } };
    if (args[1] === 'chats') return { chats: [{ home: false, lastSaid: '其它' }, { home: true, lastActivityAt: 'now', lastAsked: '进度', lastSaid: '已好' }] };
    if (args[1] === 'inbox') return { messages: [
      inboundMail(friend), inboundMail(peer), { ...inboundMail(peer), from_handle: 'other', body: inboundMail(peer).body + '泄漏' },
      { type: 'status', thread_id: 'msg_sent', id: 'msg_reply', run_id: 'run_dot', to_handle: 'run:run_dot', body: '已办妥', created_at: '2026-01-02' },
    ] };
    throw Error('unexpected');
  } });
  const invoke = async (name, args = {}) => {
    const reply = await handle(rpc(1, 'tools/call', { name, arguments: args }));
    return reply.result ?? reply.error;
  };
  return { ...f, calls, cli, media, invoke, env, initialize: async () => (await handle(rpc(1, 'initialize'))).result.instructions };
}

test('项目按名精确匹配，真实 CLI 投影补查任务、进度、指纹、返修与本机图片索引', async t => {
  const { invoke, calls } = setup(t);
  const view = (await invoke('project_read', { projectName: 'agentBOAT' })).structuredContent;
  assert.equal(view.revision, 9);
  assert.deepEqual(view.images.map(i => i.kind), ['summary_decision', 'summary_acceptance', 'artifact']);
  assert.equal(view.images[2].artifactId, 'f');
  assert.equal(view.tasks[0].rework[0].note, '改字');
  assert.equal(view.tasks[0].acceptance[0].revision, 4);
  assert.match(view.tasks[0].decisions[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(view.tasks[1].blocked.revision, 7);
  assert.doesNotMatch(JSON.stringify(view), /private\/|https:/);
  assert.equal(calls.length, 4);
  assert.equal((await invoke('project_read', { projectName: 'agent' })).isError, true);
  assert.equal((await invoke('project_read', { projectId: 'p1', taskId: 't' })).structuredContent.tasks.length, 1);
});

test('同名项目和助手不自动猜测，非法路径、空消息与缺少确认不投递', async t => {
  const { invoke, calls } = setup(t, { request: name => name === 'workspace.overview.brief'
    ? { projects: [{ id: '1', name: 'p' }, { id: '2', name: 'P' }] } : undefined });
  const res = await invoke('send_to_project', { projectName: 'p', message: '不要投递' });
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.candidates.length, 2);
  assert.equal((await invoke('send_to_peer', { peerName: '小章', message: 'hi' })).isError, true);
  assert.equal((await invoke('send_to_peer', { peerName: 'Mac' })).isError, true);
  assert.equal((await invoke('get_image', { kind: 'artifact', taskId: 't', path: 'secret' })).code, -32602);
  const { confirmText, ...rest } = feedbackArgs;
  assert.equal((await invoke('submit_feedback', rest)).code, -32602);
  assert.equal((await invoke('submit_feedback', { ...rest, confirmText: '  ' })).code, -32602);
  assert.equal(calls.length, 2);
});

test('白名单在总览、刷新、收件、发送、代录均生效，严格匹配插件来源和对端编号', async t => {
  const { invoke, calls } = setup(t, { env: { DOT_MCP_ALLOWED_PEERS: ' Mac ' } });
  const overview = await invoke('workspace_overview');
  assert.deepEqual(overview.structuredContent.peers.map(p => p.name), ['Mac']);
  const links = await invoke('links_read', { refresh: true, peerName: '小章' });
  assert.deepEqual(calls.slice(2, 4).map(c => c[1].operation), ['refresh', 'read']);
  const mac = links.structuredContent.peers[0];
  assert.equal(mac.projects[0].revision, 17);
  assert.equal(mac.delegateFeedback, true);
  assert.equal(mac.projects[0].tasks[0].decisions[0].itemId, 'd');
  const reply = await invoke('read_agent_replies', { target: 'peer', limit: 1 });
  assert.equal(reply.structuredContent.peers[0].text, 'Mac的正文');
  assert.deepEqual(reply.structuredContent.peers[0].attachments, ['展示.png']);
  for (const data of [overview, links, reply]) assert.doesNotMatch(JSON.stringify(data), /朋友|hidden|private|泄漏/);
  assert.equal((await invoke('send_to_peer', { peerId: 'hidden', message: 'hi' })).isError, true);
  assert.equal((await invoke('submit_feedback', { ...feedbackArgs, scope: 'peer', peerName: '朋友' })).isError, true);
  assert.ok(!calls.some(([n, a]) => a.operation === 'send' || n === 'workspace.linkFeedback'));
});

test('配置文件默认、空数组、坏配置拒绝、环境变量优先和按 ID 匹配', async t => {
  const { invoke, dir, env } = setup(t);
  const file = path.join(dir, 'dot-mcp-config.json');
  writeFileSync(file, '{"allowedPeers":["hidden"]}');
  assert.equal((await invoke('links_read')).structuredContent.peers[0].id, 'hidden');
  writeFileSync(file, '{"allowedPeers":[]}');
  assert.equal((await invoke('links_read')).structuredContent.peers.length, 2);
  env.DOT_MCP_CONFIG_FILE = path.join(dir, 'bad');
  writeFileSync(env.DOT_MCP_CONFIG_FILE, '{');
  assert.equal((await invoke('links_read')).isError, true);
  env.DOT_MCP_ALLOWED_PEERS = 'mac';
  assert.equal((await invoke('links_read')).structuredContent.peers[0].name, 'Mac');
});


test('真实 stdio 通过隔离子进程模拟 Orca CLI，移除终端身份并只记录白名单错误码', async t => {
  const { dir, auditFile } = fixture(t);
  const fake = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const { name } = JSON.parse(data);
    assert.equal(name, 'workspace.agent');
    res.end(JSON.stringify({ ok: true, result: { result: { session: { title: '小二' } } } }));
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  t.after(() => fake.close());
  const plugin = path.join(dir, 'plugins-data', 'alayaella.agentboat');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(path.join(plugin, 'cli-endpoint.json'), JSON.stringify({ port: fake.address().port, token: 'c'.repeat(64) }));
  writeFileSync(path.join(dir, 'bot'), 'console.log(JSON.stringify({ok:true,result:{chats:[]}}))');
  writeFileSync(path.join(dir, 'orchestration'), [
    'const fs=require("node:fs");',
    'const body=fs.readFileSync(0,"utf8");',
    'const ok=!process.env.ORCA_TERMINAL_HANDLE && !process.env.ORCA_AGENT_SESSION_ID && !process.env.PASSWORD &&',
    ' !process.env.DOT_MCP_MEDIA_KEY && process.argv[2]==="send" && process.argv[4]==="plugin:alayaella.agentboat" &&',
    ' process.argv[6]==="bot:小二" && body.includes("dot-mcp-replies.jsonl");',
    'if(!ok) process.exit(3);',
    'if(body.includes("private-message")){',
    ' console.error("private-stderr");',
    ' console.log(JSON.stringify({ok:false,error:{code:"INVALID_ARGUMENT",message:body}}));process.exitCode=1;',
    '}else console.log(JSON.stringify({ok:true,result:{message:{id:"msg_test"}}}));',
  ].join('\n'));
  const frames = ['正常投递', 'private-message'].map((message, i) =>
    rpc(i, 'tools/call', { name: 'send_to_workspace_agent', arguments: { message } }));
  const [ok, failed] = await runChild(t, frames, dir, {
    ORCA_CLI_COMMAND: process.execPath, ORCA_TERMINAL_HANDLE: 'private-terminal', ORCA_AGENT_SESSION_ID: 'private-session',
    DOT_MCP_MEDIA_KEY: 'private-key', PASSWORD: 'private-password', DOT_MCP_AUDIT_FILE: auditFile,
  });
  assert.equal(ok.result.structuredContent.messageId, 'msg_test');
  assert.equal(failed.result.isError, true);
  const log = readFileSync(auditFile, 'utf8');
  assert.match(log, /orca_INVALID_ARGUMENT/);
  assert.doesNotMatch(log + JSON.stringify(failed), /private-|dot-mcp-replies/);
});

test('投递主助手，使用插件来源和独立请求编号，不创建或写入 Run', async t => {
  const { invoke, dir, cli } = setup(t);
  const sent = await invoke('send_to_workspace_agent', { message: '看图', imageBase64, subject: '测试' });
  const { status, requestId } = sent.structuredContent;
  assert.equal(status, 'pending');
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(cli.map(([a]) => a[1]), ['chats', 'send']);
  assert.deepEqual(cli[0][0], ['bot', 'chats', '--bot', '小二', '--environment', 'local', '--json']);
  const [args, text] = cli[1];
  assert.deepEqual(args, ['orchestration', 'send', '--from', 'plugin:alayaella.agentboat', '--to', 'bot:小二', '--type', 'handoff',
    '--subject', '【点点转达】测试', '--body-file', '-', '--environment', 'local', '--json']);
  assert.deepEqual(readFileSync(text.split('\n')[1].split('：')[1]), png);
  assert.match(text, /直接在本对话回复.*dot-mcp-replies\.jsonl/);
  assert.equal(JSON.parse(text.match(/\{.*\}/)[0]).replyTo, requestId);
  assert.equal(existsSync(path.join(dir, 'dot-mcp-bridge-state.json')), false);
  assert.equal((await invoke('send_to_workspace_agent', { message: 'hi', waitSeconds: 16 })).code, -32602);
});

test('无 Bot 标题时直接投递工作间 Run，旧桥接收件箱只读兼容', async t => {
  const { invoke, dir, cli } = setup(t, { request: n => n === 'workspace.agent' ? { runId: 'run_workspace' } : undefined });
  const state = path.join(dir, 'dot-mcp-bridge-state.json');
  writeFileSync(state, '{"bridgeRunId":"run_dot"}');
  const sent = await invoke('send_to_workspace_agent', { message: '如何', waitSeconds: 1 });
  assert.equal(sent.structuredContent.reply.body, '已办妥');
  assert.deepEqual(cli[0][0].slice(0, 6), ['orchestration', 'send', '--from', 'plugin:alayaella.agentboat', '--to', 'run:run_workspace']);
  assert.deepEqual(cli[1][0], ['orchestration', 'inbox', '--run', 'run_dot', '--environment', 'local', '--json', '--full']);
  const all = await invoke('read_agent_replies', { target: 'workspace' });
  assert.equal(all.structuredContent.workspace.replies[0].replyTo, 'msg_sent');
  assert.equal(readFileSync(state, 'utf8'), '{"bridgeRunId":"run_dot"}');
});

test('JSONL 逐行容错、按请求编号命中完整长回复、时间排序及文件上限', async t => {
  const body = '完整回复\n' + '长'.repeat(5000);
  let sentAlready = false;
  const { invoke, dir, auditFile } = setup(t, { orca(args, text, home) {
    if (args[1] === 'chats' && sentAlready) {
      sentAlready = false;
      return new Promise(() => {}); // A stalled Home Chat read must not block JSONL.
    }
    if (args[1] !== 'send') return;
    sentAlready = true;
    const { replyTo } = JSON.parse(text.match(/\{.*\}/)[0]);
    const lines = ['{坏行', 'null', '{"replyTo": 1}', JSON.stringify({ replyTo: 'else', text: '其它', at: '2026-12-01' }),
      JSON.stringify({ replyTo, text: body, at: '2026-11-01' })];
    setTimeout(() => writeFileSync(path.join(home, 'dot-mcp-replies.jsonl'), lines.join('\n')), 60);
  } });
  const start = Date.now();
  const sent = (await invoke('send_to_workspace_agent', { message: '进度', waitSeconds: 1 })).structuredContent;
  assert.ok(Date.now() - start < 900);
  assert.equal(sent.reply.replyTo, sent.requestId);
  assert.equal(sent.reply.body, body);
  assert.equal(sent.reply.source, 'jsonl');
  const all = (await invoke('read_agent_replies', { target: 'workspace' })).structuredContent;
  assert.deepEqual(all.workspace.replies.map(r => r.replyTo), ['else', sent.requestId]);
  assert.equal(all.workspace.homeChat.lastAsked, '进度');
  const file = path.join(dir, 'dot-mcp-replies.jsonl');
  writeFileSync(file, '{"replyTo":"noTime","text":"未指定日期"}');
  assert.equal((await invoke('read_agent_replies')).structuredContent.workspace.replies[0].replyTo, 'noTime');
  writeFileSync(file, 'a'.repeat(2 * 1024 ** 2 + 1));
  const oversized = (await invoke('read_agent_replies')).structuredContent;
  assert.deepEqual(oversized.workspace.replies, []);
  assert.match(oversized.warnings.join(), /长回复文件/);
  assert.doesNotMatch(readFileSync(auditFile, 'utf8'), /完整回复|未指定日期/);
});

test('Home Chat 仅把发送后时间前进且内容更新的答复作为实时近况', async t => {
  let n = 0;
  const { invoke, cli } = setup(t, { orca: args => args[1] === 'chats' ? {
    chats: [{ home: true, lastActivityAt: 1700000000000 + n, lastSaid: n++ ? '新答复' : '旧答复' }],
  } : undefined });
  const sent = await invoke('send_to_workspace_agent', { message: '如何', waitSeconds: 1 });
  assert.equal(sent.structuredContent.reply.body, '新答复');
  assert.equal(sent.structuredContent.reply.source, 'homeChat');
  assert.deepEqual(cli.map(([args]) => args[1]), ['chats', 'send', 'chats']);
});

test('自由回复单图、图文及纯图数组在即时等待和稍后查收时都返回可访问的 Markdown 图链', async t => {
  let payload;
  const { invoke, dir, media, auditFile } = setup(t, { orca(args, text, home) {
    if (args[1] !== 'send') return;
    assert.match(text, /dot-mcp-outbox\/.*"images":\["文件名"\]/);
    const { replyTo } = JSON.parse(text.match(/\{.*\}/)[0]);
    writeFileSync(path.join(home, 'dot-mcp-replies.jsonl'), JSON.stringify({ replyTo, ...payload }));
  } });
  await cleanupMedia(media);
  const picture = path.join(media.outboxDir, 'comic.jpg');
  writeFileSync(picture, jpg);
  writeFileSync(path.join(media.outboxDir, '封面.png'), png);
  const base = await serveRelay(t, (_, res) => res.writeHead(502).end(), media);
  for (payload of [{ image: 'comic.jpg' }, { text: '请看漫画', image: { file: picture, label: '漫画' } },
    { images: [{ file: '封面.png', label: '封面' }, 'comic.jpg'] }]) {
    const sent = await invoke('send_to_workspace_agent', { message: '发图', waitSeconds: 1 });
    const received = await invoke('read_agent_replies', { target: 'workspace' });
    assert.equal(sent.structuredContent.status, 'replied');
    for (const response of [sent, received]) {
      const { reply, workspace, warnings, voiceSummary } = response.structuredContent;
      const row = reply ?? workspace.replies[0];
      assert.equal(row.replyTo, sent.structuredContent.requestId);
      assert.deepEqual(warnings, []);
      assert.equal(row.images.length, payload.images?.length ?? 1);
      assert.equal(response.content.filter(b => b.type === 'image').length, row.images.length);
      assert.ok(row.images.every(i => i.inlineDelivered && !i.inlineTranscoded && i.outboxFile));
      assert.equal(row.images[0].label, payload.image?.label ?? payload.images?.[0].label ?? 'comic.jpg');
      if (payload.text) assert.equal(row.body, payload.text);
      assert.doesNotMatch(voiceSummary, /https:|sig=/);
      assert.ok(!JSON.stringify(response).includes('dot-mcp-outbox'));
      for (const image of row.images) {
        const url = new URL(image.imageUrl);
        assert.equal(url.origin, media.origin);
        assert.match(url.pathname, /^\/media\/[a-f0-9]{32}\.(jpg|png)$/);
        assert.ok(response.content[0].text.includes('![' + image.label + '](' + image.imageUrl + ')'));
        const ttl = Date.parse(image.expiresAt) - Date.now();
        assert.ok(ttl > 890_000 && ttl <= 900_000);
        const fetched = await fetch(base + url.pathname + url.search);
        assert.equal(fetched.status, 200);
        assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(fetched.headers.get('content-type'), image.mimeType);
        const data = Buffer.from(await fetched.arrayBuffer());
        assert.equal(data.length, image.bytes);
        assert.deepEqual(data, image.mimeType === 'image/png' ? png : jpg);
        assert.ok(!readFileSync(auditFile, 'utf8').includes(url.searchParams.get('sig')));
      }
    }
  }
  assert.ok(!readFileSync(auditFile, 'utf8').includes(dir));
});

test('自由回复拒绝越界、链接、伪装、过期和超限文件，坏图不影响同条文字及有效图', async t => {
  const { invoke, dir, media, auditFile } = setup(t);
  const box = media.outboxDir;
  mkdirSync(box);
  const outside = path.join(dir, 'private.png');
  writeFileSync(outside, png);
  writeFileSync(path.join(box, 'ok.png'), png);
  writeFileSync(path.join(box, 'fake.png'), 'not an image');
  writeFileSync(path.join(box, 'huge.png'), Buffer.concat([png], previewLimit + 1));
  writeFileSync(path.join(box, 'old.png'), png);
  utimesSync(path.join(box, 'old.png'), 0, 0);
  symlinkSync(dir, path.join(box, 'junction'), 'junction');
  linkSync(outside, path.join(box, 'hard.png'));
  const invalid = ['../private.png', '..\\private.png', outside, path.join(box, 'junction', 'private.png'),
    'junction/private.png', 'hard.png', 'ok.png\0.jpg', 'fake.png', 'huge.png', 'old.png', 'missing.png'];
  try {
    symlinkSync(outside, path.join(box, 'link.png'), 'file');
    invalid.push('link.png');
  } catch (e) {
    // Creating a file symlink can require elevation on Windows. The directory junction is mandatory.
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
  }
  for (const file of invalid) await assert.rejects(publishOutboxImage(file, media));
  await assert.rejects(publishOutboxImage('private.png', { ...media, outboxDir: path.join(box, 'junction') }));
  assert.equal(existsSync(media.mediaDir), false);
  const rows = invalid.map((file, i) => ({ replyTo: String(i), text: '保留原文', images: [file, 'ok.png'] }));
  writeFileSync(path.join(dir, 'dot-mcp-replies.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const response = await invoke('read_agent_replies', { target: 'workspace', limit: 20 });
  assert.ok(response.structuredContent.warnings.length);
  assert.equal(response.structuredContent.workspace.replies.length, rows.length);
  for (const row of response.structuredContent.workspace.replies) {
    assert.equal(row.body, '保留原文');
    assert.deepEqual(row.images.map(i => i.label), ['ok.png']);
  }
  assert.doesNotMatch(JSON.stringify(response), /private\.png|junction|dot-mcp-outbox|fake\.png/);
  assert.doesNotMatch(readFileSync(auditFile, 'utf8'), /sig=|private|outbox|https:|保留原文|ok\.png/);
});

test('只为选中的回复签发图链，每条至多八张，标签不能注入额外链接', async t => {
  const { invoke, dir, media } = setup(t);
  mkdirSync(media.outboxDir);
  writeFileSync(path.join(media.outboxDir, 'comic.png'), png);
  const rows = [{ replyTo: 'old', image: 'comic.png' }, { replyTo: 'new', images: [
    { file: 'comic.png', label: '标题](https://private.invalid)\n![坏图' }, ...Array(8).fill('comic.png'),
  ] }];
  writeFileSync(path.join(dir, 'dot-mcp-replies.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const response = await invoke('read_agent_replies', { target: 'workspace', limit: 1 });
  const row = response.structuredContent.workspace.replies[0];
  assert.equal(row.replyTo, 'new');
  assert.equal(row.images.length, 8);
  assert.equal(row.totalImages, 9);
  assert.equal(row.returnedImages, 8);
  assert.match(response.structuredContent.warnings.join(), /八张/);
  assert.doesNotMatch(response.content[0].text, /private\.invalid/);
  assert.equal(readdirSync(media.mediaDir).length, 8);
});

test('自定义发图目录只清理过期和超量的常规图片，保留无关文件和联接', async t => {
  const { dir } = fixture(t);
  const box = path.join(dir, 'custom-outbox');
  const media = mediaSettings({ DOT_MCP_OUTBOX_DIR: box }, dir);
  await cleanupMedia(media);
  assert.equal(media.outboxDir, box);
  const now = Date.now();
  for (let i = 0; i < 102; i++) {
    const file = path.join(box, i + '.JPEG');
    writeFileSync(file, jpg);
    utimesSync(file, new Date(now - i * 1000), new Date(now - i * 1000));
  }
  for (const [name, data] of [['expired.png', png], ['notes.txt', png], ['unrelated.png', 'keep']]) {
    const file = path.join(box, name);
    writeFileSync(file, data);
    utimesSync(file, 0, 0);
  }
  await cleanupMedia(media);
  assert.equal(readdirSync(box).filter(name => name.endsWith('.JPEG')).length, 100);
  assert.equal(existsSync(path.join(box, '99.JPEG')), true);
  assert.equal(existsSync(path.join(box, '100.JPEG')), false);
  utimesSync(path.join(box, '99.JPEG'), 0, 0);
  const outside = path.join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'old.png'), png);
  utimesSync(path.join(outside, 'old.png'), 0, 0);
  const junction = path.join(box, 'archive.png');
  symlinkSync(outside, junction, 'junction');
  await cleanupMedia({ ...media, outboxDir: junction + path.sep });
  await cleanupMedia(media);
  assert.equal(lstatSync(junction).isSymbolicLink(), true);
  assert.equal(existsSync(path.join(box, '99.JPEG')), false);
  assert.equal(existsSync(path.join(outside, 'old.png')), true);
  assert.equal(existsSync(path.join(box, 'expired.png')), false);
  assert.equal(existsSync(path.join(box, 'notes.txt')), true);
  assert.equal(readFileSync(path.join(box, 'unrelated.png'), 'utf8'), 'keep');
});

test('initialize 按角色和白名单路由，别名支持名称、ID、数组和环境白名单', async t => {
  const { dir, initialize, invoke, calls } = setup(t, { env: { DOT_MCP_ALLOWED_PEERS: 'mac' },
    request: n => n === 'workspace.agent' ? { session: { title: '天才程序员小二' }, runId: 'run_workspace' } : undefined });
  writeFileSync(path.join(dir, 'dot-mcp-config.json'), JSON.stringify({ selfAlias: '二哥', allowedPeers: ['hidden'],
    peerAliases: { Mac: ['阿章', '小管家'], mac: '章哥', hidden: '隐藏同事' } }));
  const instructions = await initialize();
  assert.match(instructions, /前台沟通总管.*明确点名具体项目/);
  assert.match(instructions, /二哥.*天才程序员小二.*send_to_workspace_agent/);
  assert.match(instructions, /阿章.*小管家.*天才管家小章.*Mac.*send_to_peer/);
  assert.doesNotMatch(instructions, /隐藏同事|朋友/);
  const data = (await invoke('links_read', { peerName: '阿章' })).structuredContent;
  assert.ok(data.peers[0].aliases.includes('章哥'));
  await invoke('send_to_peer', { peerName: '章哥', message: '转告' });
  assert.equal(calls.at(-1)[1].id, 'mac');
  assert.equal(calls.at(-1)[1].operation, 'send');
  assert.equal((await invoke('send_to_peer', { peerName: '隐藏同事', message: '转告' })).isError, true);
});

test('别名冲突或格式错误拒绝发送，面板超时和离线回退通用路由', async t => {
  const { dir, invoke, calls } = setup(t);
  for (const config of [{ selfAlias: [] }, { peerAliases: null }, { peerAliases: [] }, { peerAliases: { Mac: [''] } },
    { peerAliases: { Mac: 4 } }, { peerAliases: { Mac: [] } }, { peerAliases: { Mac: '同名', hidden: '同名' } }]) {
    writeFileSync(path.join(dir, 'dot-mcp-config.json'), JSON.stringify(config));
    assert.equal((await invoke('send_to_peer', { peerName: '同名', message: '测试' })).isError, true);
    if (!config.peerAliases?.hidden) assert.equal((await invoke('links_read')).isError, true);
  }
  assert.ok(!calls.some(([, a]) => a.operation === 'send'));
  for (const request of [() => { throw Error('offline'); }, () => new Promise(() => {})]) {
    const start = Date.now();
    const instructions = await setup(t, { request }).initialize();
    assert.ok(Date.now() - start < 1500);
    assert.match(instructions, /主助手统筹.*send_to_workspace_agent.*links_read.*send_to_peer/);
  }
});

test('项目、对端和本地或委托反馈写入仅走插件 HTTP 接口', async t => {
  const { invoke, cli, calls } = setup(t);
  await invoke('send_to_project', { projectId: 'p1', message: '项目' });
  await invoke('send_to_peer', { peerId: 'mac', message: '消息' });
  await invoke('submit_feedback', feedbackArgs);
  await invoke('submit_feedback', { ...feedbackArgs, scope: 'peer', peerId: 'mac' });
  assert.deepEqual(cli, []);
  assert.deepEqual(calls.filter(([n, a]) => a.operation === 'send' || a.requestId).map(([n]) => n),
    ['workspace.message.receipt', 'workspace.links', 'project.feedback', 'workspace.linkFeedback']);
});

test('项目回执直达或排队，对端图片使用原生 files，不暴露对端快照', async t => {
  const { invoke, calls, dir } = setup(t, { env: { DOT_MCP_ALLOWED_PEERS: 'mac' } });
  const sent = await invoke('send_to_project', { projectName: 'AgentBoat', message: '看图', imageBase64 });
  assert.equal(sent.structuredContent.nativeMail.messageId, 'native');
  const projectInput = calls.at(-1)[1];
  assert.equal(projectInput.projectId, 'p1');
  assert.equal(projectInput.runId, 'run_workspace');
  assert.match(projectInput.text, /^\[点点语音转达\] 看图/);
  assert.deepEqual(readFileSync(projectInput.text.split('：').at(-1)), png);
  const queued = setup(t, { request: n => n === 'workspace.message.receipt' ? { queued: '已排队' } : undefined });
  assert.equal((await queued.invoke('send_to_project', { projectId: 'p1', message: 'hi' })).structuredContent.queued, '已排队');
  const response = await invoke('send_to_peer', { peerName: '小章', imageBase64, imageFileName: '../../bad.exe' });
  assert.doesNotMatch(JSON.stringify(response), /朋友|hidden/);
  const [name, input] = calls.at(-1);
  assert.equal(name, 'workspace.links');
  assert.equal(input.operation, 'send');
  assert.equal(input.id, 'mac');
  assert.equal(input.runId, 'run_workspace');
  assert.equal('text' in input, false);
  assert.equal(path.dirname(input.files[0]), path.join(dir, 'dot-mcp-inbox'));
  assert.deepEqual(readFileSync(input.files[0]), png);
  assert.notEqual(input.requestId, projectInput.requestId);
});

test('本机验收、受阻、决定、版本冲突及原 Orca 业务决定来源限制', async t => {
  const { invoke, calls } = setup(t);
  assert.equal((await invoke('submit_feedback', feedbackArgs)).structuredContent.state, 'submitted');
  assert.equal(calls.at(-1)[0], 'project.feedback');
  assert.equal(calls.at(-1)[1].revision, 9);
  assert.equal(calls.at(-1)[1].items[0].itemRevision, 4);
  assert.equal(calls.at(-1)[1].items[0].note, '我验收通过');
  assert.equal((await invoke('submit_feedback', { ...feedbackArgs, itemRevision: 2 })).isError, true);
  assert.equal(calls.at(-1)[0], 'project.agent.read');
  const decision = { taskId: 't', projectId: 'p1', itemId: 'd', kind: 'decision', answer: '黄', confirmText: '选黄' };
  await invoke('submit_feedback', decision);
  assert.equal(calls.at(-1)[1].items[0].answer, '黄');
  assert.match(calls.at(-1)[1].items[0].fingerprint, /^[a-f0-9]{64}$/);
  await invoke('submit_feedback', { taskId: 'b', projectId: 'p1', itemId: 'b', kind: 'blocked', note: '已恢复', confirmText: '已恢复' });
  assert.equal(calls.at(-1)[1].items[0].itemRevision, 7);
  const refusal = setup(t, { request: n => n === 'project.feedback'
    ? { ok: false, error: { message: '代录原 Orca 业务决定需要提供用户消息来源和版本' } } : undefined });
  assert.match((await refusal.invoke('submit_feedback', decision)).content[0].text, /send_to_workspace_agent/);
});

test('对端反馈仅用对方开放的项目授权与版本，不接受本机反向授予的权限', async t => {
  const { invoke, calls } = setup(t);
  const args = { ...feedbackArgs, scope: 'peer', peerId: 'mac', result: 'changes_requested', note: '请修改' };
  const r = await invoke('submit_feedback', args);
  assert.equal(r.structuredContent.state, 'submitted');
  const [name, input] = calls.at(-1);
  assert.equal(name, 'workspace.linkFeedback');
  assert.equal(input.id, 'mac');
  assert.equal(input.revision, 17);
  assert.equal(input.items[0].itemRevision, 4);
  assert.equal((await invoke('submit_feedback', { ...args, projectId: 'locked' })).isError, true);
  assert.equal(calls.filter(([n]) => n === 'workspace.linkFeedback').length, 1);
});

function previews(bytes = png) {
  return (name, args) => {
    if (!name.endsWith('Preview')) return;
    const { offset, key } = args;
    const result = offset === undefined ? { key: 'private-key', type: 'image/png', size: bytes.length, name: '展示.png' } :
      key === 'private-key' ? bytes.subarray(offset, offset + (bytes.length > 1024 ? 262144 : 13)).toString('base64') : '';
    return { ok: true, result: { result } };
  };
}
test('登记图预检与逐块读取，经真实代理流式取图，拒绝篡改、过期、丢失、穿越', async t => {
  const { invoke, calls, media } = setup(t, { request: previews() });
  let forwarded = 0;
  const base = await serveRelay(t, (_, res) => { forwarded++; res.end(); }, media);
  for (const kind of ['summary_acceptance', 'summary_decision', 'artifact']) {
    calls.length = 0;
    const args = kind === 'artifact' ? { artifactId: 'f' } : { itemId: 'a' };
    const r = await invoke('get_image', { projectId: 'p1', taskId: 't', kind, ...args, includeBase64: true });
    assert.equal(calls[0][0], kind === 'artifact' ? 'project.artifactPreview' : 'project.summaryImagePreview');
    assert.equal(calls[0][1].kind, kind === 'artifact' ? undefined : kind.slice(8));
    assert.equal('offset' in calls[0][1], false);
    assert.equal(calls[1][1].offset, 0);
    assert.equal(calls[2][1].offset, 13);
    assert.equal(calls[2][1].key, 'private-key');
    const { imageUrl, bytes } = r.structuredContent;
    assert.equal(bytes, png.length);
    assert.equal(r.content[0].text, '![展示.png](' + imageUrl + ')');
    assert.deepEqual(r.content[1], { type: 'image', data: imageBase64, mimeType: 'image/png' });
    const u = new URL(imageUrl);
    assert.match(u.pathname, /^\/media\/[0-9a-f]{32}\.png$/);
    const response = await fetch(base + u.pathname + u.search);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'private, max-age=300');
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    const signed = (file, exp) => '/media/' + file + '?exp=' + exp + '&sig=' +
      createHmac('sha256', Buffer.from(media.key, 'hex')).update(file + '\n' + exp).digest('hex');
    assert.equal((await fetch(base + signed(path.basename(u.pathname), Date.now() - 10))).status, 403);
    assert.equal((await fetch(base + signed('0'.repeat(32) + '.png', Date.now() + 1000))).status, 404);
    u.searchParams.set('sig', '0'.repeat(64));
    assert.equal((await fetch(base + u.pathname + u.search)).status, 403);
    const traversal = await new Promise((resolve, reject) => httpRequest(base, { path: signed('../secret.png', Date.now() + 1000) },
      res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end());
    assert.equal(traversal, 403);
  }
  assert.equal(forwarded, 0);
});

test('点点须能直接看图，默认返回 MCP 本体，可显式关闭，超大或断片预览失败', async t => {
  const args = { projectId: 'p1', taskId: 't', kind: 'artifact', artifactId: 'f' };
  const { invoke } = setup(t, { request: previews(Buffer.concat([png], inlineLimit)) });
  assert.equal((await invoke('get_image', args)).content[1].type, 'image');
  assert.equal((await invoke('get_image', { ...args, includeBase64: false })).content.length, 1);
  const response = await invoke('get_image', { ...args, includeBase64: true });
  assert.equal(response.content.length, 2);
  assert.equal(response.structuredContent.inlineBytes, inlineLimit);
  assert.equal(response.structuredContent.inlineTranscoded, false);
  for (const size of [previewLimit + 1, 42]) {
    const { invoke } = setup(t, { request: (_, a) => a.offset === undefined ? { size, type: 'image/png', key: 'k' } : '' });
    assert.equal((await invoke('get_image', args)).isError, true);
  }
});


const upload = host => ({ image: { download_url: 'https://' + host + '/tmp?sig=private-signature', file_name: '../disk.exe' } });
const hydrated = upload('files.example.com');
const cdn = upload('files.oaiusercontent.com');
const publicIP = { family: 4, address: '8.8.8.8' };
const fakeIP = { family: 4, address: '198.18.0.154' };
function httpImage(data, statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([data]), { statusCode, headers });
}

test('三项工具接收公网水合、Fake-IP 水合和 Base64，投递编号与回执一致，审计不含图片信息', async t => {
  const { invoke, cli, calls, media, auditFile } = setup(t);
  const downloads = [];
  media.detectFakeIp = () => true;
  media.resolve = async host => [host === 'files.example.com' ? publicIP : fakeIP];
  media.request = async (url, pinned) => {
    downloads.push([url.hostname, pinned]);
    return httpImage(png);
  };
  const info = { imageFileName: '../private-name.jpg', imageMimeType: 'image/png' };
  const workspace = await invoke('send_to_workspace_agent', { message: '看图', ...cdn, ...info });
  const text = cli.at(-1)[1];
  assert.equal(JSON.parse(text.match(/\{.*\}/)[0]).replyTo, workspace.structuredContent.requestId);
  assert.deepEqual(readFileSync(text.split('\n')[1].split('：')[1]), png);
  const project = await invoke('send_to_project', { projectId: 'p1', message: '看图', ...hydrated });
  assert.equal(calls.at(-1)[1].requestId, project.structuredContent.requestId);
  assert.deepEqual(readFileSync(calls.at(-1)[1].text.split('：').at(-1)), png);
  const peer = await invoke('send_to_peer', { peerId: 'mac', imageBase64, ...info });
  assert.equal(calls.at(-1)[1].requestId, peer.structuredContent.requestId);
  assert.deepEqual(readFileSync(calls.at(-1)[1].files[0]), png);
  const ids = [workspace, project, peer].map(r => r.structuredContent.requestId);
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(downloads, [['files.oaiusercontent.com', fakeIP], ['files.example.com', publicIP]]);
  assert.equal(readdirSync(media.inboxDir).length, 3);
  for (const name of readdirSync(media.inboxDir)) assert.match(name, /^\d{13}-[0-9a-f-]{36}\.png$/);
  const log = readFileSync(auditFile, 'utf8');
  assert.doesNotMatch(log, /https:|sig=|private-|oaiusercontent|example\.com|disk\.exe/);
  assert.ok(!log.includes(imageBase64));
});

test('传图参数错误给出可操作提示，下载前拦下冲突，缺失内层 MIME 时仍按外层校验文件头', async t => {
  const { invoke, media, cli, calls, auditFile } = setup(t);
  let lookups = 0;
  media.resolve = async () => { lookups++; return [publicIP]; };
  media.request = async () => httpImage(png);
  const send = args => invoke('send_to_workspace_agent', { message: '看图', ...args });
  const image = { ...cdn.image, mime_type: 'image/png' };
  for (const [args, expected] of [
    [{ image, imageBase64 }, '请只传 image 或 imageBase64 之一，不要同时提供两种图片来源。'],
    [{ image, imageMimeType: 'image/jpeg' }, 'image.mime_type 与 imageMimeType 不一致。'],
    [{ imageFileName: 'a.png' }, '缺少图片内容，请提供 image 或 imageBase64。'],
    [{ imageMimeType: 'image/png' }, '缺少图片内容，请提供 image 或 imageBase64。'],
  ]) {
    const error = await send(args);
    assert.equal(error.isError, true);
    assert.equal(error.content[0].text, expected);
  }
  const raw = await send({ image: '/mnt/data/test.jpg' });
  assert.equal(raw.code, -32602);
  assert.match(raw.message, /自动水合.*download_url.*不直接读取本地路径.*imageBase64 与 imageMimeType/);
  assert.equal(lookups, 0);
  assert.deepEqual(calls, []);
  const mismatch = await send({ ...cdn, imageMimeType: 'image/jpeg' });
  assert.equal(mismatch.isError, true);
  assert.equal(lookups, 1);
  assert.deepEqual(cli, []);
  assert.equal(existsSync(media.inboxDir), false);
  media.resolve = async () => [fakeIP];
  media.detectFakeIp = () => false;
  const unavailable = await send(cdn);
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.content[0].text, /未检测到.*Fake-IP.*imageBase64/);
  assert.doesNotMatch(JSON.stringify(unavailable), /https:|sig=|private-|oaiusercontent/);
  media.detectFakeIp = () => true;
  assert.equal((await send({ image, imageMimeType: 'IMAGE/PNG' })).structuredContent.status, 'pending');
  const log = readFileSync(auditFile, 'utf8');
  assert.doesNotMatch(log, /mnt|test\.jpg|https:|sig=|private-|oaiusercontent/);
  assert.ok(!log.includes(imageBase64));
});

test('Fake-IP 只接受指定附件 CDN，环境关闭时拒绝，每一跳重查域名和环境', async t => {
  const { media } = setup(t);
  let downloads = 0;
  media.resolve = async () => [{ family: 4, address: '198.18.0.50' }];
  media.request = async () => { downloads++; return httpImage(png); };
  media.detectFakeIp = () => false;
  await assert.rejects(ingestInboundImage(cdn, media), /未检测到.*Fake-IP.*imageBase64/);
  media.detectFakeIp = () => true;
  for (const host of ['evil.com', 'attacker.blob.core.windows.net', 'oaidalleapiprod.evil.blob.core.windows.net',
    'eviloaiusercontent.com', 'files.oaiusercontent.com.evil.com', 'other.openai.com', 'other.files.openai.com'])
    await assert.rejects(ingestInboundImage(upload(host), media), /受信任.*CDN.*imageBase64/);
  for (const host of ['198.18.0.1', '8.8.8.8', '[::1]', '[::ffff:198.18.0.1]', 'nas', 'nas.local', 'nas.lan',
    'nas.internal', 'nas.arpa', 'nas.ts.net', 'nas.invalid', '-bad.oaiusercontent.com', 'bad..oaiusercontent.com'])
    await assert.rejects(ingestInboundImage(upload(host), media), /公网图片域名/);
  assert.equal(downloads, 0);
  for (const host of ['oaiusercontent.com', 'files.oaiusercontent.com', 'a.b.oaiusercontent.com',
    'files.openai.com', 'cdn.openai.com', 'oaidalleapiprodscus.blob.core.windows.net'])
    assert.deepEqual(readFileSync(await ingestInboundImage(upload(host), media)), png);
  for (const [location, error] of [['https://127.0.0.1/', /公网图片域名/], ['https://evil.com/', /受信任/],
    ['https://cdn.openai.com/', /未检测到/]]) {
    let hops = 0;
    media.detectFakeIp = () => location !== 'https://cdn.openai.com/' || hops === 0;
    media.request = async () => { hops++; return httpImage(png, 302, { location }); };
    await assert.rejects(ingestInboundImage(cdn, media), error);
    assert.equal(hops, 1);
  }
});

test('本机 DNS 或非内部网卡可识别 Fake-IP，HTTPS 保留原域名校验证书并固定已核验地址', async t => {
  const { media } = setup(t);
  let servers = ['192.168.50.1'], internal = true;
  t.mock.method(dns, 'getServers', () => servers);
  t.mock.method(os, 'networkInterfaces', () => ({ tun: [{ internal, family: 'IPv4', address: '198.19.0.1' }] }));
  const get = t.mock.method(https, 'get', (url, options, respond) => {
    const response = httpImage(png);
    respond(response);
    return response;
  });
  media.resolve = async () => [fakeIP, publicIP];
  await assert.rejects(ingestInboundImage(cdn, media), /未检测到/);
  assert.equal(get.mock.callCount(), 0);
  servers = ['198.18.0.2'];
  await ingestInboundImage(cdn, media);
  servers = [];
  internal = false;
  await ingestInboundImage(cdn, media);
  assert.equal(get.mock.callCount(), 2);
  for (const { arguments: [url, options] } of get.mock.calls) {
    assert.equal(url.hostname, 'files.oaiusercontent.com');
    assert.equal(options.servername, url.hostname);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    assert.equal(options.autoSelectFamily, false);
    assert.deepEqual(await new Promise(resolve => options.lookup(url.hostname, {}, (...args) => resolve(args))),
      [null, fakeIP.address, 4]);
  }
});

test('水合地址仅接受 HTTPS，全地址检查和逐跳复核，拒绝私网、混合解析与超跳', async t => {
  const { media } = setup(t);
  let downloads = 0;
  const request = async () => { downloads++; return httpImage(png); };
  for (const address of ['127.2.3.4', '10.0.0.1', '172.31.255.255', '192.168.0.1', '100.64.0.1', '100.127.1.1', '169.254.1.1',
    '0.0.0.0', '0.1.2.3', '192.0.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'febf::1',
    'fc00::1', 'fd00::1', '::ffff:8.8.8.8', '::ffff:7f00:1', '::ffff:198.18.0.154']) {
    const denied = { family: address.includes(':') ? 6 : 4, address };
    for (const addresses of [[denied], [publicIP, denied], [fakeIP, denied]]) {
      const resolve = async () => addresses;
      await assert.rejects(ingestInboundImage(cdn, { ...media, resolve, request, detectFakeIp: () => true }), /私网/);
    }
  }
  for (const url of ['http://example.invalid', 'file:///tmp/x', 'https://user:password@files.invalid'])
    await assert.rejects(ingestInboundImage({ image: { download_url: url } }, { ...media, request }), /HTTPS/);
  assert.equal(downloads, 0);
  const resolve = async host => [host === 'files.example.com' ? publicIP : { address: '::1', family: 6 }];
  for (const location of ['http://files.example.com', 'https://private.example.com', '/redirect']) {
    let n = 0;
    await assert.rejects(ingestInboundImage(hydrated, { ...media, resolve, request: async () => {
      n++; return httpImage(png, 302, { location });
    } }));
    assert.equal(n, location === '/redirect' ? 4 : 1);
  }
  assert.equal(existsSync(media.inboxDir), false);
});

test('下载 PNG/JPEG 和 Base64 使用魔数与随机文件名，拦截伪装和超限内容', async t => {
  const { media } = setup(t);
  const resolve = async (host, options) => {
    assert.equal(host, 'files.example.com');
    assert.deepEqual(options, { all: true });
    return [publicIP];
  };
  const download = data => ingestInboundImage(hydrated, { ...media, resolve, request: async (url, pinned) => {
    assert.deepEqual(pinned, publicIP);
    return httpImage(data);
  } });
  for (const data of [png, jpg]) {
    const file = await download(data);
    assert.equal(path.dirname(file), media.inboxDir);
    assert.match(path.basename(file), /^\d{13}-[0-9a-f-]{36}\.(png|jpg)$/);
    assert.deepEqual(readFileSync(file), data);
  }
  assert.deepEqual(readFileSync(await ingestInboundImage({ imageBase64 }, media)), png);
  const oversized = Buffer.alloc(15 * 1024 ** 2 + 1);
  png.copy(oversized);
  for (const data of [Buffer.from('<svg>'), oversized]) {
    await assert.rejects(download(data));
    await assert.rejects(ingestInboundImage({ imageBase64: data.toString('base64') }, media));
  }
  await assert.rejects(ingestInboundImage({ imageBase64, imageMimeType: 'image/jpeg' }, media));
  await assert.rejects(ingestInboundImage({ imageBase64, ...hydrated }, media));
  assert.equal(readdirSync(media.inboxDir).length, 3);
});

test('定期清理只处理自有命名的过期媒体及超过百张的收件', async t => {
  const { media } = setup(t);
  for (const dir of [media.inboxDir, media.mediaDir]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'retain.png'), png);
  }
  for (let i = 0; i < 102; i++) writeFileSync(path.join(media.inboxDir, (Date.now() + i) + '-' + 'a'.repeat(36) + '.jpg'), jpg);
  for (const dir of [media.inboxDir, media.mediaDir]) {
    const file = path.join(dir, dir === media.inboxDir ? '1234567890000-' + 'b'.repeat(36) + '.png' : '0'.repeat(32) + '.png');
    writeFileSync(file, png);
    utimesSync(file, 0, 0);
  }
  await cleanupMedia(media);
  assert.equal(readdirSync(media.inboxDir).length, 101);
  assert.deepEqual(readdirSync(media.mediaDir), ['retain.png']);
});

test('审计仅记录工具和状态，不留正文、图链签名、密钥、口令、Base64 或异常', async t => {
  const { invoke, auditFile, media } = setup(t, { env: { PASSWORD: 'private-password' }, request: previews() });
  await invoke('send_to_workspace_agent', { message: '私密正文', imageBase64 });
  const response = await invoke('get_image', { projectId: 'p1', taskId: 't', kind: 'artifact', artifactId: 'f' });
  const log = readFileSync(auditFile, 'utf8');
  assert.match(log, /send_to_workspace_agent/);
  for (const secret of [media.key, 'private-', imageBase64, '私密正文', 'sig=', new URL(response.structuredContent.imageUrl).searchParams.get('sig')])
    assert.ok(!log.includes(secret));
});

test('等待超时不重发，无有效时间的主聊天记录不会冒充本次回复', async t => {
  const { invoke, dir, cli } = setup(t);
  const res = await invoke('send_to_workspace_agent', { message: '在吗', waitSeconds: 1 });
  assert.equal(res.structuredContent.status, 'pending');
  assert.match(res.content[0].text, /read_agent_replies/);
  assert.equal(existsSync(path.join(dir, 'dot-mcp-bridge-state.json')), false);
  assert.equal(cli.filter(([a]) => a[1] === 'send').length, 1);
});

test('对端不可用时保留本机近况，回执不明和未授权项目不会显示已提交', async t => {
  const local = setup(t, { request: n => n === 'workspace.links' ? { ok: false } : undefined });
  const all = (await local.invoke('read_agent_replies')).structuredContent;
  assert.equal(all.workspace.homeChat.lastSaid, '已好');
  assert.deepEqual(all.warnings, ['对端查询失败']);
  const { invoke } = setup(t, { request: n => n === 'workspace.linkFeedback' ? { state: 'uncertain' } : undefined });
  const receipt = await invoke('submit_feedback', { ...feedbackArgs, scope: 'peer', peerId: 'mac' });
  assert.equal(receipt.isError, true);
  assert.equal(receipt.structuredContent.state, 'uncertain');
});

test('同一工具不能混用两种图片，未通过白名单前不下载或写入', async t => {
  const { invoke, media, calls } = setup(t, { env: { DOT_MCP_ALLOWED_PEERS: 'mac' } });
  assert.equal((await invoke('send_to_project', { projectId: 'p1', message: '测试', ...hydrated, imageBase64 })).isError, true);
  assert.equal((await invoke('send_to_peer', { peerId: 'hidden', imageBase64 })).isError, true);
  assert.equal(existsSync(media.inboxDir), false);
  assert.deepEqual(calls, [['workspace.links', { operation: 'read' }]]);
});
