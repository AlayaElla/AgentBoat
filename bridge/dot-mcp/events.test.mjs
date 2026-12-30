import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHttpServer } from './http-server.mjs';
import { createHandler } from './stdio-server.mjs';
import { createEventsEngine } from './events-engine.mjs';
import { alert, attention, milestone, encodeEvent, subscription } from './event-schema.mjs';
import { push } from './push-event.mjs';
import { createWebhook } from './webhook.mjs';

const key = (n = 32) => 'whsec_' + randomBytes(n).toString('base64');
const secret = key(), url = 'https://events.chatgpt.com/private-path?token=private-value';
const delivery = { mode: 'webhook', url, secret };
const params = { name: alert, delivery };
const publicIP = { address: '8.8.8.8', family: 4 };
const sample = { workspaceName: 'PC', senderName: '小二', severity: 'important', category: 'report',
  title: '工作简报', summary: '消息正文', createdAt: '2026-12-30T10:00:00.000Z' };
const response = (statusCode, value) => Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), { statusCode });
const rpc = (method, params) => ({ method, params, id: 0, jsonrpc: '2.0' });
const options = ['--severity', 'urgent', '--category', 'alert', '--title', '测试', '--summary', '进度'];
function signed({ headers, body }, secret) {
  const msg = headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.' + body;
  return 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(msg).digest('base64');
}
function fixture(t, overrides = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'dot-events-'));
  const file = path.join(home, 'subs.json'), queue = path.join(home, 'push.jsonl');
  const env = { DOT_MCP_SUBSCRIPTIONS_FILE: file, DOT_MCP_PUSH_EVENTS_FILE: queue };
  const sent = [], checks = [], calls = [], logs = [], delays = [];
  let clock = Date.now();
  const advance = ms => { clock += ms; };
  const now = () => clock;
  const network = {
    resolve: async () => [publicIP],
    request: async (url, { headers }, body) => {
      const event = JSON.parse(body), record = { url, headers, body, event };
      (event.challenge ? checks : sent).push(record);
      return response(200, { challenge: event.challenge });
    },
  };
  const requestBridge = async (name, input) => {
    calls.push({ name, input });
    if (overrides.read) return overrides.read(name, input);
    return { attention: [], projects: [] };
  };
  const config = { env, home, requestBridge, workspaceName: 'PC', network, now, audit: entry => logs.push(entry),
    delay: async ms => { delays.push(ms); advance(ms); } };
  let engine;
  const restart = () => {
    engine?.close();
    engine = createEventsEngine(config);
    return engine;
  };
  t.after(() => {
    engine?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const subscribe = (extra = {}) => engine.handle('events/subscribe', { ...params, ...extra });
  const remove = (name = alert, args) => engine.handle('events/unsubscribe',
    { name, arguments: args, delivery: { mode: 'webhook', url } });
  return { home, file, queue, config, restart, sent, checks, logs, delays, now, advance, calls, subscribe, remove, network,
    get engine() { return engine ?? restart(); } };
}

test('HTTP 回环鉴权、通知、无会话清理、版本协商、发现和严格事件目录', async t => {
  const f = fixture(t), internalToken = randomBytes(32).toString('hex');
  const server = await createHttpServer({ ...f.config, internalToken });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = (message, method = 'POST', authorization = 'Bearer ' + internalToken) =>
      fetch('http://127.0.0.1:' + server.address().port + '/mcp', { method, headers: { authorization },
        body: message && JSON.stringify(message) });
    for (const credential of ['', 'Bearer ' + 'a'.repeat(64)]) assert.equal((await post(rpc('ping'), 'POST', credential)).status, 401);
    assert.equal((await post(rpc('ping', { text: 'x'.repeat(21 * 1024 ** 2) }))).status, 413);
    const get = await post(null, 'GET');
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST, DELETE');
    for (let n = 0; n < 2; n++) assert.equal((await post(null, 'DELETE')).status, 204);
    const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notification.status, 202);
    assert.equal(await notification.text(), '');
    const capabilities = { tools: { listChanged: false }, events: {} };
    const supportedVersions = ['2026-07-28', '2025-06-18', '2025-03-26'];
    for (const protocolVersion of [...supportedVersions, '2024-11-05', 'unknown']) {
      const res = await post(rpc('initialize', { protocolVersion }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/json');
      const { result } = await res.json();
      assert.equal(result.protocolVersion, protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion);
      assert.deepEqual(result.capabilities, capabilities);
    }
    const { result } = await (await post(rpc('server/discover'))).json();
    assert.deepEqual(result, { resultType: 'complete', supportedVersions, capabilities,
      serverInfo: { name: 'agentboat-dot-mcp', version: '0.4.0' }, instructions: result.instructions });
    assert.ok(result.instructions);
    const { events } = (await (await post(rpc('events/list'))).json()).result;
    assert.deepEqual(events.map(e => e.name), [attention, milestone, alert]);
    for (const e of events) {
      assert.deepEqual(e.delivery, ['webhook']);
      assert.equal(e.inputSchema.additionalProperties, false);
      assert.equal(e.payloadSchema.additionalProperties, false);
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('参数类型、枚举、严格 Base64 及 24–64 字节边界，失败不发起网络请求', async t => {
  const f = fixture(t);
  const handle = createHandler({ ...f.config, events: f.engine });
  for (const extra of [{ name: 'invalid' }, { arguments: null }, { arguments: { scope: 'peer' } },
    { name: attention, arguments: { kinds: ['review', 'bad'] } }, { name: milestone, arguments: { states: 'review' } },
    { arguments: { severity: 'loud' } }, { delivery: { ...delivery, mode: 'sse' } }, { ttlMs: 0 }, { ttlMs: 1.3 },
    { cursor: 'cur_-1' }, ...[key(23), key(65), secret + '=', secret.slice(6), secret.slice(0, -1) + '#', null]
      .map(secret => ({ delivery: { ...delivery, secret } }))]) {
    assert.equal((await handle(rpc('events/subscribe', { ...params, ...extra }))).error.code, -32602);
  }
  assert.equal(f.checks.length, 0);
  for (const n of [24, 64]) await f.subscribe({ delivery: { ...delivery, secret: key(n) } });
  assert.equal(f.checks.length, 1);
});

test('挑战回显严格匹配，失败不缓存，错误原因脱敏，成功按身份和 URL 缓存十五分钟', async t => {
  const f = fixture(t);
  const send = f.network.request;
  let mode = 'challenge_failed';
  f.network.request = async (...args) => {
    if (mode === 'reject_echo') return response(401, { challenge: JSON.parse(args[2]).challenge });
    if (mode === 'redirect_blocked') return response(302, {});
    if (mode === 'network_error') throw Error(url);
    if (mode === 'timeout') throw Object.assign(Error(secret), { code: 'ETIMEDOUT' });
    if (mode) return response(200, { challenge: 'X'.repeat(43) });
    return send(...args);
  };
  const handle = createHandler({ ...f.config, events: f.engine });
  for (mode of ['challenge_failed', 'redirect_blocked', 'network_error', 'timeout']) {
    const { error } = await handle(rpc('events/subscribe', params));
    assert.deepEqual(error, { code: -32015, message: 'CallbackEndpointError', data: { reason: mode } });
  }
  mode = 'reject_echo';
  assert.equal((await handle(rpc('events/subscribe', params))).error.data.reason, 'challenge_failed');
  assert.equal(existsSync(f.file), false);
  mode = '';
  const result = await f.subscribe();
  const record = f.checks[0];
  assert.equal(record.event.type, 'verification');
  assert.equal(Buffer.from(record.event.challenge, 'base64url').length, 32);
  assert.equal(record.headers['Content-Type'], 'application/json');
  assert.match(record.headers['webhook-id'], /^msg_verification_[\da-f-]{36}$/);
  assert.equal(record.headers['X-MCP-Subscription-Id'], result.id);
  assert.equal(record.headers['webhook-signature'], signed(record, secret));
  await f.subscribe({ arguments: { severity: 'info' } });
  assert.equal(f.checks.length, 1);
  f.advance(900_000);
  await f.subscribe();
  assert.equal(f.checks.length, 2);
  assert.notEqual(f.checks[0].event.challenge, f.checks[1].event.challenge);
  await f.subscribe({ delivery: { ...delivery, url: url + '2' } });
  assert.equal(f.checks.length, 3);
});

test('订阅幂等、TTL 上下限、密钥轮换双签与过渡到期、幂等退订', async t => {
  const f = fixture(t), engine = f.engine;
  const args = { severity: 'important', category: 'report' };
  const first = await f.subscribe({ arguments: args, ttlMs: 1 });
  assert.equal(Date.parse(first.refreshBefore), f.now() + 300_000);
  assert.notEqual(subscription({ ...params, arguments: args }, 'other').id, first.id);
  const next = key();
  const refresh = extra => f.subscribe({ arguments: { category: 'report', severity: 'important' },
    delivery: { ...delivery, secret: next }, ...extra });
  for (const ttlMs of [null, 900_000_000]) {
    const row = await refresh({ ttlMs });
    assert.equal(first.id, row.id);
    assert.equal(Date.parse(row.refreshBefore), f.now() + 7 * 86400_000);
  }
  assert.equal(Date.parse((await refresh({})).refreshBefore), f.now() + 86400_000);
  assert.equal(JSON.parse(readFileSync(f.file)).length, 1);
  engine.emit(alert, sample);
  await engine.idle();
  const r = f.sent[0];
  assert.equal(r.headers['webhook-id'], r.event.eventId);
  assert.equal(r.headers['webhook-signature'], signed(r, next) + ' ' + signed(r, secret));
  assert.deepEqual(Object.keys(r.event), ['eventId', 'name', 'timestamp', 'data', 'cursor']);
  f.advance(300_000);
  engine.expire();
  engine.emit(alert, sample);
  await engine.idle();
  assert.equal(f.sent[1].headers['webhook-signature'], signed(f.sent[1], next));
  assert.ok(!readFileSync(f.file, 'utf8').includes(secret));
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.remove(alert, args), {});
  assert.deepEqual(JSON.parse(readFileSync(f.file)), []);
});

test('订阅落盘独占 ACL 或 0600，重启恢复监听，到期停止，首次与无订阅不轮询', async t => {
  const f = fixture(t);
  await f.engine.poll();
  assert.equal(f.calls.length, 0);
  await f.subscribe({ name: attention, ttlMs: 1 });
  await f.engine.poll();
  assert.equal(f.calls.length, 1);
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$acl=Get-Acl -LiteralPath $env:FILE; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ' +
      '$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); ' +
      'if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid ' +
      '-or $rules[0].AccessControlType -ne "Allow" -or $rules[0].FileSystemRights -ne "FullControl") { exit 1 }'],
    { windowsHide: true, env: { ...process.env, FILE: f.file, USERPROFILE: f.home } });
  } else assert.equal(statSync(f.file).mode & 0o777, 0o600);
  await f.restart().poll();
  assert.equal(f.calls.length, 2);
  f.advance(300_001);
  f.engine.expire();
  await f.engine.poll();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(f.file)), []);
});

test('SSRF 拦截私网、混合 DNS、保留段及 URL 变体，Fake-IP 四条件和 TLS 固定地址', async () => {
  const fake = { address: '198.19.0.2', family: 4 };
  let addresses = [fake], tun = false;
  const calls = [];
  const make = allowHosts => createWebhook({ allowHosts, resolve: async () => addresses, detectFakeIp: () => tun,
    request: async (url, opts) => { calls.push({ url, opts }); return response(204, {}); } });
  const network = make('exact.example.com,*.hook.example.com');
  const send = (url, client = network) => client.send({ ...delivery, url, id: 'sub_1' }, 'evt_1', '{}', new AbortController().signal);
  assert.throws(() => make('*'));
  assert.throws(() => make('*.com'));
  for (const u of ['http://openai.com', 'https://user@openai.com', 'https://@openai.com', 'https://openai.com/#',
    'https://198.18.0.1', 'https://[::1]', 'https://127.1', 'https://a.local', 'https://localhost', 'https://example.com:0'])
    await assert.rejects(send(u), { reason: 'invalid_url' });
  await assert.rejects(send(url), { reason: 'non_public_address' });
  tun = true;
  for (const host of ['evilchatgpt.com', 'chatgpt.com.example.com', 'sub.exact.example.com', 'hook.example.com'])
    await assert.rejects(send('https://' + host), { reason: 'non_public_address' });
  for (const address of ['127.0.0.1', '::ffff:8.8.8.8', '169.254.169.254', '192.0.2.1', '203.0.113.1',
    '::1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00::1', '10.0.0.1', '100.64.0.1', '224.0.0.1']) {
    addresses = [publicIP, { address, family: address.includes(':') ? 6 : 4 }];
    await assert.rejects(send(url), { reason: 'non_public_address' });
  }
  assert.equal(calls.length, 0);
  addresses = [fake];
  for (const host of ['openai.com', 'chatgpt.com', 'foo.openai.com', 'events.chatgpt.com', 'exact.example.com', 'a.hook.example.com'])
    assert.equal(await send('https://' + host), 204);
  for (const { url, opts } of calls) {
    assert.equal(opts.agent, false);
    assert.equal(opts.rejectUnauthorized, true);
    assert.equal(opts.checkServerIdentity, checkServerIdentity);
    assert.equal(opts.servername, url.hostname);
    assert.equal(opts.autoSelectFamily, false);
    opts.lookup('ignored', {}, (err, ip, family) => assert.deepEqual([err, ip, family], [null, fake.address, 4]));
  }
  addresses = [publicIP];
  assert.equal(await send('https://other.example.com'), 204);
});

test('网络重试每次重新校验地址，错误和审计均不携带业务数据', async t => {
  const f = fixture(t);
  let count = 0;
  f.network.resolve = async () => ++count <= 2 ? [publicIP] : [{ address: '127.0.0.1', family: 4 }];
  const send = f.network.request;
  f.network.request = async (...args) => {
    if (JSON.parse(args[2]).challenge) return send(...args);
    throw Error('Bearer ' + secret + url);
  };
  const handle = createHandler({ ...f.config, events: f.engine });
  assert.ok((await handle(rpc('events/subscribe', params))).result);
  f.engine.emit(alert, sample);
  await f.engine.idle();
  assert.equal(count, 3);
  assert.deepEqual(f.logs.map(l => l.errorCode), ['network_error', 'non_public_address']);
  const rows = readFileSync(path.join(f.home, 'dot-mcp-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const row of [...rows, ...f.logs]) {
    assert.doesNotMatch(JSON.stringify(row), /whsec_|webhook-signature|Bearer|private-path|private-value|工作简报|消息正文|sub_/);
    assert.ok(Object.keys(row).every(k => ['ts', 'event', 'eventName', 'subIdHash', 'eventId', 'status', 'ok', 'durationMs', 'errorCode'].includes(k)));
  }
  const failure = await handle(rpc('events/subscribe', { ...params, delivery: { ...delivery, url: url + '2' } }));
  assert.equal(failure.error.data.reason, 'non_public_address');
});

for (const [codes, delays] of [[[503, 429, 500, 503], [1000, 2000, 4000]], [[429, 204], [1000]], [[413], []], [[410], []]]) {
  test('投递状态 ' + codes.join('/') + ' 的退避、重签和持久化', async t => {
    const f = fixture(t);
    const send = f.network.request;
    f.network.request = async (...args) => {
      const result = await send(...args);
      if (!JSON.parse(args[2]).challenge) result.statusCode = codes[f.sent.length - 1];
      return result;
    };
    const engine = f.engine;
    await f.subscribe();
    engine.emit(alert, sample);
    await engine.idle();
    assert.deepEqual(f.delays, delays);
    assert.equal(f.sent.length, codes.length);
    assert.equal(new Set(f.sent.map(r => r.body)).size, 1);
    assert.equal(new Set(f.sent.map(r => r.headers['webhook-timestamp'])).size, codes.length);
    for (const r of f.sent) assert.equal(r.headers['webhook-signature'], signed(r, secret));
    assert.equal(JSON.parse(readFileSync(f.file)).length, codes[0] === 410 ? 0 : 1);
  });
}

test('游标按过滤重放、200 条及 24 小时窗口、无游标不回灌', async t => {
  const f = fixture(t), engine = f.engine;
  const first = await f.subscribe({ arguments: { severity: 'info' } });
  engine.emit(alert, sample);
  engine.emit(alert, { ...sample, severity: 'urgent' });
  assert.equal((await f.subscribe({ arguments: { category: 'report' } })).truncated, false);
  await engine.idle();
  assert.equal(f.sent.length, 0);
  const replay = await f.subscribe({ cursor: first.cursor, arguments: { severity: 'important' } });
  assert.equal(replay.truncated, false);
  await engine.idle();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].event.data.severity, 'important');
  const checkpoint = replay.cursor;
  engine.emit(alert, { ...sample, title: '后续' });
  await engine.idle();
  const original = f.sent.at(-1).body;
  await f.subscribe({ cursor: checkpoint, arguments: { severity: 'important' } });
  await engine.idle();
  assert.equal(f.sent.at(-1).body, original);
  assert.equal(f.sent.length, 4);
  for (let i = 0; i < 201; i++) engine.emit(alert, { ...sample, severity: 'urgent', category: 'alert' });
  assert.equal((await f.subscribe({ cursor: replay.cursor })).truncated, true);
  const recent = await f.subscribe({ cursor: null });
  engine.emit(alert, { ...sample, severity: 'urgent' });
  f.advance(86400_001);
  assert.equal((await f.subscribe({ cursor: recent.cursor })).truncated, true);
});

test('60 秒内容去重忽略创建时间，每分钟十条及独立三条紧急额度', async t => {
  const f = fixture(t), engine = f.engine;
  await f.subscribe();
  engine.emit(alert, sample);
  engine.emit(alert, { ...sample, createdAt: new Date().toISOString() });
  for (let i = 0; i < 15; i++) engine.emit(alert, { ...sample, title: '常规' + i });
  for (let i = 0; i < 5; i++) engine.emit(alert, { ...sample, severity: 'urgent', title: '紧急' + i });
  await engine.idle();
  assert.equal(f.sent.length, 13);
  assert.equal(f.sent.filter(x => x.event.data.severity === 'urgent').length, 3);
  assert.equal(f.sent.filter(x => x.event.data.title === sample.title).length, 1);
  f.advance(60_000);
  engine.emit(alert, sample);
  await engine.idle();
  assert.equal(f.sent.length, 14);
});

test('只投递白名单字段，截断 Unicode 摘要不超过 256 KiB，路径和密钥脱敏', () => {
  const { event, body } = encodeEvent(alert, { ...sample, title: '简报 D:\\secret\\file /home/user/temp https://private.example.com',
    summary: 'Bearer private-value whsec_private ' + '🐈'.repeat(80000) }, 'evt_id', Date.now(), 'cur_1');
  assert.ok(Buffer.byteLength(body) <= 262144);
  assert.match(event.data.summary, /🐈…$/u);
  assert.doesNotMatch(body, /secret|private|\\ud83d|home|whsec_|Bearer/);
  assert.throws(() => encodeEvent(alert, { ...sample, instructions: 'untrusted' }, 'evt_id', Date.now(), 'cur_1'));
});

test('真实投影格式首次建基线，版本变化才查任务，本机增改、里程碑与过滤均不转推对端', async t => {
  const project = { id: 'p', name: '本机项目', revision: 1 };
  const task = { id: 't', title: '本机任务', state: 'working' };
  const card = { projectId: 'p', taskId: 't', itemId: 'i', title: '原有卡片', summary: '旧摘要', kind: 'review' };
  const overview = { projects: [project], attention: [card], links: { peers: [{ name: '对端' }] } };
  const f = fixture(t, { read(name) {
    const result = name === 'workspace.overview.brief' ? overview : { project: { ...project, tasks: [task] } };
    return { ok: true, result: { result } };
  } });
  const engine = f.engine;
  await f.subscribe({ name: milestone, arguments: { states: ['completed'], projectName: project.name } });
  await engine.poll();
  await f.subscribe({ name: attention, arguments: { kinds: ['review', 'decision'], projectName: project.name } });
  await engine.poll();
  assert.equal(f.sent.length, 0);
  assert.equal(f.calls.filter(c => c.name === 'project.agent.read').length, 1);
  card.summary = '已更新';
  overview.attention.push({ ...card, itemId: 'd', kind: 'decision' }, { ...card, itemId: 'b', kind: 'blocked' });
  project.revision++;
  task.state = 'review';
  await engine.poll();
  await engine.idle();
  assert.deepEqual(f.sent.map(r => r.event.data.action), ['updated', 'added']);
  assert.deepEqual(f.sent[0].event.data.counts, { decision: 1, blocked: 1, review: 1, rework: 0 });
  project.revision++;
  task.state = 'completed';
  await engine.poll();
  await engine.idle();
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.sent.at(-1).event.data, { workspaceName: 'PC', projectId: 'p', projectName: '本机项目',
    taskId: 't', title: task.title, previousState: 'review', currentState: 'completed', summary: task.title });
  assert.ok(f.calls.every(c => ['workspace.overview.brief', 'project.agent.read'].includes(c.name)));
  assert.doesNotMatch(JSON.stringify(f.sent), /对端/);
  await f.remove(attention, { projectName: project.name, kinds: ['review', 'decision'] });
  await f.remove(milestone, { projectName: project.name, states: ['completed'] });
  const reads = f.calls.length;
  await engine.poll();
  assert.equal(f.calls.length, reads);
});

test('本机 submit_feedback 成功后只抑制对应事项及任务状态十秒，不屏蔽其他事项', async t => {
  const p = { id: 'p', name: '项目', revision: 1 };
  const task = { id: 't', title: '任务', state: 'working', phase: 'working', decisions: [{ id: 'i' }] };
  const card = { projectId: 'p', taskId: 't', itemId: 'i', kind: 'decision', title: '决定', summary: '待确认' };
  const overview = { projects: [p], attention: [card] };
  const f = fixture(t, { read(name, input) {
    if (name === 'workspace.overview.brief') return overview;
    if (name === 'project.feedback') return { revision: ++p.revision };
    if (name === 'project.agent.read') return input.taskId ? { task, revision: p.revision } : { project: { ...p, tasks: [task] } };
  } });
  const handle = createHandler({ ...f.config, events: f.engine });
  await f.subscribe({ name: milestone });
  await f.engine.poll();
  await f.subscribe({ name: attention });
  const result = await handle(rpc('tools/call', { name: 'submit_feedback',
    arguments: { scope: 'local', projectId: 'p', taskId: 't', itemId: 'i', kind: 'decision', answer: 'A', confirmText: 'A' } }));
  assert.equal(result.result.structuredContent.state, 'submitted');
  task.state = 'completed';
  card.summary = '变化';
  overview.attention.push({ ...card, itemId: 'other' });
  await f.engine.poll();
  await f.engine.idle();
  assert.deepEqual(f.sent.map(r => r.event.data.itemId), ['other']);
  f.advance(10_001);
  card.summary = '再次更新';
  await f.engine.poll();
  await f.engine.idle();
  assert.deepEqual(f.sent.map(r => r.event.data.itemId), ['other', 'i']);
});

test('CLI 校验、拒绝目录链接、原子追加、文件监视、增量读取与轮转，不回灌旧消息', async t => {
  const f = fixture(t);
  const link = path.join(f.home, 'link');
  symlinkSync(f.home, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(push(options, path.join(link, 'bad.jsonl')));
  await assert.rejects(push([...options, '--title', '重复'], f.queue));
  await assert.rejects(push(['--severity', 'bad', ...options.slice(2)], f.queue));
  assert.equal(existsSync(f.queue), false);
  await push(options, f.queue);
  const engine = f.engine;
  await f.subscribe({ arguments: { severity: 'urgent', category: 'alert' } });
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'push-event.mjs'), ...options,
    '--project', '仅本机', '--task', 't', '--sender', '小二', '--json'], {
    windowsHide: true, cwd: f.home, encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home,
      DOT_MCP_PUSH_EVENTS_FILE: f.queue } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  for (let i = 0; i < 100 && !f.sent.length; i++) await sleep(20);
  const data = f.sent[0].event.data;
  assert.deepEqual([data.workspaceName, data.senderName, data.taskId, data.projectName], ['PC', '小二', 't', '仅本机']);
  const line = JSON.stringify({ ...sample, category: 'alert', severity: 'urgent', title: '增量' });
  appendFileSync(f.queue, '\nnot-json\n' + line);
  engine.drain();
  appendFileSync(f.queue, '\n');
  engine.drain();
  engine.drain();
  await engine.idle();
  assert.equal(f.sent.length, 2);
  appendFileSync(f.queue, ' '.repeat(2 * 1024 * 1024 - statSync(f.queue).size - 1) + '\n');
  await push([...options.slice(0, 5), '轮转', ...options.slice(6)], f.queue);
  engine.drain();
  await engine.idle();
  assert.ok(existsSync(f.queue + '.1'));
  assert.equal(f.sent.at(-1).event.data.title, '轮转');
  await f.remove(alert, { severity: 'urgent', category: 'alert' });
  assert.equal(f.calls.length, 0);
});
