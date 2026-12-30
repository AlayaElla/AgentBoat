import { createHttpServer } from './http-server.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cleanupMedia, mediaSettings, serveMedia } from './media-store.mjs';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createServer as createPortReservation } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const loopback = '127.0.0.1';
const hopHeaders = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function forwarded(headers) {
  const copy = { ...headers };
  for (const name of [...hopHeaders, ...(headers.connection ?? '').split(',')])
    delete copy[name.trim().toLowerCase()];
  return copy;
}

// Fixed upstream only. Do not rewrite Host, OAuth cookies, redirects or X-Forwarded-*.
export function createNoBufferProxy(upstreamPort, media = mediaSettings()) {
  return createServer((req, res) => {
    if (/^\/media(?:\/|%|\?|$)/i.test(req.url)) {
      void serveMedia(req, res, media).catch(() => res.destroy());
      return;
    }
    const mcp = req.url.split('?')[0] === '/mcp';
    if (mcp) res.setHeader('X-Accel-Buffering', 'no');
    const outgoing = forwarded(req.headers);
    // Node won't select chunked encoding automatically for methods such as DELETE.
    if (req.headers['transfer-encoding'] === 'chunked') outgoing['transfer-encoding'] = 'chunked';
    const upstream = request({
      host: loopback, port: upstreamPort, method: req.method, path: req.url, headers: outgoing,
    }, response => {
      const headers = forwarded(response.headers);
      if (mcp) headers['x-accel-buffering'] = 'no';
      res.writeHead(response.statusCode, headers);
      res.flushHeaders();
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    req.on('error', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}

async function run(host, port, executable, ...args) {
  const origin = args.indexOf('--external-url');
  if (origin < 0) throw Error('Missing --external-url');
  const media = { ...mediaSettings(), origin: args[origin + 1], key: randomBytes(32).toString('hex') };
  const password = process.env.PASSWORD;
  delete process.env.PASSWORD;
  const internalToken = randomBytes(32).toString('hex');
  const backend = await createHttpServer({ internalToken, media });
  backend.listen(0, loopback);
  await once(backend, 'listening');
  // Release the OS-selected loopback port just before starting the pinned proxy.
  const reservation = createPortReservation();
  reservation.listen(0, loopback);
  await once(reservation, 'listening');
  const inner = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const server = createNoBufferProxy(inner, media);
  const sweep = () => cleanupMedia(media).catch(() => console.error('Media cleanup failed.'));
  void sweep();
  const cleanup = setInterval(sweep, 60_000).unref();
  const child = spawn(executable, ['--listen', loopback + ':' + inner, ...args,
    '--', 'http://' + loopback + ':' + backend.address().port], {
    stdio: 'ignore', windowsHide: true,
    env: { ...process.env, PASSWORD: password, PROXY_BEARER_TOKEN: internalToken },
    detached: process.platform !== 'win32',
  });
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    process.stdin.destroy();
    server.close();
    server.closeAllConnections();
    backend.close();
    backend.closeAllConnections();
    clearInterval(cleanup);
    if (child.pid && child.exitCode === null && !child.signalCode) {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
        killer.on('exit', code => { if (code) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
      }
    }
  }
  child.once('error', () => stop(1));
  child.once('exit', code => stop(code ?? 1));
  server.once('error', err => { console.error('Bridge listener:', err.code); stop(1); });
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));
  // PowerShell holds the other end open. Also stop if the launcher disappears.
  if (process.platform === 'win32') process.stdin.once('end', () => stop(0)).resume();

  for (let attempt = 0; !stopping && attempt < 150; attempt++) {
    const ready = await fetch('http://' + loopback + ':' + inner + '/healthz', {
      redirect: 'manual', signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    await ready?.body?.cancel();
    if (ready?.ok && !stopping) {
      server.listen(Number(port), host, () => console.error('Bridge ready on ' + host + ':' + server.address().port));
      return;
    }
    await delay(100);
  }
  if (!stopping) { console.error('OAuth proxy did not become ready.'); stop(1); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await run(...process.argv.slice(2)); }
  catch {
    // Parse errors from persisted state can include a snippet of the original secret.
    console.error('Bridge startup failed. Check event settings, storage permissions and listener availability.');
    process.exitCode = 1;
  }
}
