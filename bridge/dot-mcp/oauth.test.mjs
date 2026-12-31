import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

const origin = 'https://bridge.example.com', redirect = 'https://client.example.com/callback';
const json = { 'Content-Type': 'application/json' };
const sha = bytes => createHash('sha256').update(bytes);
const random = () => randomBytes(32).toString('base64url');

// Only replace the outbound receiver in the isolated Node child. The three listeners, OAuth,
// DCR, PKCE, password login and HTTP transport are real. No DNS or public connection is needed.
const receiver = String.raw`
import dns from 'node:dns/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
dns.lookup = async host => host === 'receiver.example.com' ? [{ address: '8.8.8.8', family: 4 }] : [];
syncBuiltinESMExports();
https.request = (url, opts, done) => Object.assign(new EventEmitter(), {
  end(body) {
    const { challenge } = JSON.parse(body);
    done(Object.assign(Readable.from([Buffer.from(JSON.stringify({ challenge }))]), { statusCode: 200 }));
  }
});
`;

function executable() {
  const exe = process.env.DOT_MCP_TEST_PROXY || path.join(os.homedir(), '.agentboat/bin/mcp-auth-proxy.exe');
  assert.equal(sha(readFileSync(exe)).digest('hex'), '7fdbed7e1fece8849102514b59aef78fb9111a2c1dd1eef4809dbfd23ee78665');
  return exe;
}

function environment(dir, password) {
  return { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir, HOME: dir,
    USERPROFILE: dir, ORCA_USER_DATA_PATH: dir, PASSWORD: password, DOT_MCP_BACKGROUND: '1' };
}

async function start(dir, password) {
  const exe = executable();
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(receiver),
    path.join(import.meta.dirname, 'no-buffer-proxy.mjs'), '127.0.0.1', '0', exe, '--no-auto-tls',
    '--external-url', origin, '--data-path', path.join(dir, 'proxy'), '--refresh-token-grace-period', '0s',
    '--consent-title', 'AgentBoat'], { cwd: dir, windowsHide: true,
    env: environment(dir, password) });
  const ended = once(child, 'close');
  const stop = async () => {
    child.stdin.end();
    const [code] = await ended;
    assert.equal(code, 0);
  };
  try {
    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Bridge readiness timeout')), 20_000);
      child.stderr.on('data', bytes => {
        const match = bytes.toString().match(/Bridge ready on 127\.0\.0\.1:(\d+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
      ended.then(() => { clearTimeout(timeout); reject(Error('Bridge exited')); }, reject);
    });
    const base = 'http://127.0.0.1:' + port;
    async function rpc(method, params, token) {
      const response = await fetch(base + '/mcp', { method: 'POST',
        headers: { ...json, Accept: 'application/json, text/event-stream', ...(token && { authorization: 'Bearer ' + token }) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(response.headers.get('x-accel-buffering'), 'no');
      if (!token) { assert.equal(response.status, 401); await response.body.cancel(); return; }
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.error, undefined);
      return data.result;
    }
    return { base, rpc, stop };
  } catch (e) { await stop(); throw e; }
}

async function authorize(base, password) {
  const cookies = new Map();
  async function go(url, body, headers = {}) {
    const u = new URL(url, origin);
    assert.equal(u.origin, origin);
    const r = await fetch(base + u.pathname + u.search, { redirect: 'manual', method: body ? 'POST' : 'GET', body,
      headers: { ...headers, cookie: [...cookies].map(pair => pair.join('=')).join('; ') } });
    for (const cookie of r.headers.getSetCookie()) {
      const [key, ...parts] = cookie.split(';')[0].split('=');
      cookies.set(key, parts.join('='));
    }
    const text = await r.text(), location = r.headers.get('location');
    assert.ok(r.status >= 200 && r.status < 400, u.pathname + ' ' + r.status);
    return { text, location, url };
  }
  const meta = JSON.parse((await go('/.well-known/oauth-authorization-server')).text);
  const registration = await go(meta.registration_endpoint, JSON.stringify({ client_name: 'AgentBoat test',
    redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'] }), json);
  const { client_id } = JSON.parse(registration.text);
  const verifier = random(), state = random();
  const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: sha(verifier).digest('base64url'), state });
  let step = await go(meta.authorization_endpoint + '?' + params);
  for (let i = 0; i < 10 && !step.location?.startsWith(redirect); i++) {
    if (step.location) step = await go(step.location);
    else if (step.text.includes('name="password"')) {
      const rd = step.text.match(/name="rd" value="([^"]+)"/)[1];
      step = await go('/.auth/login', new URLSearchParams({ rd, password }));
    } else step = await go(step.url, new URLSearchParams());
  }
  const result = new URL(step.location).searchParams;
  assert.equal(result.get('state'), state);
  const tokens = await go(meta.token_endpoint, new URLSearchParams({ code: result.get('code'), client_id,
    grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier }));
  const { access_token, refresh_token } = JSON.parse(tokens.text);
  assert.ok(access_token && refresh_token);
  return access_token;
}

async function legacyToken(dir, password) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const host = '127.0.0.1:' + reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(executable(), ['--listen', host, '--no-auto-tls', '--external-url', origin,
    '--data-path', path.join(dir, 'proxy'), '--refresh-token-grace-period', '0s', '--consent-title', 'AgentBoat',
    '--', process.execPath, path.join(import.meta.dirname, 'stdio-server.mjs')],
  { env: environment(dir, password), cwd: dir, windowsHide: true, stdio: 'ignore' });
  const ended = once(child, 'close');
  const base = 'http://' + host;
  try {
    for (let n = 0; n < 100 && child.exitCode === null; n++) {
      const res = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000), redirect: 'manual' }).catch(() => null);
      await res?.body.cancel();
      if (res?.ok) return await authorize(base, password);
      await delay(100);
    }
    throw Error('Legacy proxy unavailable');
  } finally {
    if (child.exitCode === null) child.kill();
    await ended;
  }
}

test('v2.11.5 TransparentBackend 实际回环 OAuth、DCR、PKCE、发现与订退，重启沿用原授权', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dot-oauth-'));
  const password = random();
  let app;
  try {
    const token = await legacyToken(dir, password);
    app = await start(dir, password);
    await app.rpc('initialize', {});
    const init = await app.rpc('initialize', { protocolVersion: '2026-07-28' }, token);
    assert.deepEqual(init.capabilities.events, {});
    assert.deepEqual((await app.rpc('server/discover', {}, token)).capabilities, init.capabilities);
    assert.equal((await app.rpc('events/list', {}, token)).events.length, 3);
    const delivery = { mode: 'webhook', url: 'https://receiver.example.com/callback' };
    const name = 'workspace.agent.alert';
    const subscribed = await app.rpc('events/subscribe',
      { name, delivery: { ...delivery, secret: 'whsec_' + randomBytes(32).toString('base64') } }, token);
    assert.match(subscribed.id, /^sub_[a-f0-9]{24}$/);
    await app.stop();
    app = undefined;
    app = await start(dir, password);
    const { tools } = await app.rpc('tools/list', {}, token);
    assert.equal(tools.length, 11);
    for (const name of ['read_artifact', 'inspect_media'])
      assert.equal(tools.find(t => t.name === name).annotations.readOnlyHint, true);
    const box = path.join(dir, '.agentboat', 'dot-mcp-outbox');
    mkdirSync(box, { recursive: true });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    writeFileSync(path.join(box, 'preview.png'), Buffer.from(png, 'base64'));
    const image = await app.rpc('tools/call', { name: 'get_image', arguments: { kind: 'outbox', outboxFile: 'preview.png' } }, token);
    assert.deepEqual(image.content[1], { type: 'image', mimeType: 'image/png', data: png });
    assert.equal(image.structuredContent.inlineDelivered, true);
    const signed = new URL(image.structuredContent.imageUrl);
    const original = await fetch(app.base + signed.pathname + signed.search);
    assert.equal(original.status, 200);
    assert.equal(Buffer.from(await original.arrayBuffer()).toString('base64'), png);
    assert.equal((await fetch(app.base + signed.pathname)).status, 403);
    assert.deepEqual(await app.rpc('events/unsubscribe', { name, delivery }, token), {});
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, '.agentboat/dot-mcp-subscriptions.json'))), []);
  } finally {
    try { await app?.stop(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  }
});
