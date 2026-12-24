import { spawn } from 'node:child_process';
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
export function createNoBufferProxy(upstreamPort) {
  return createServer((req, res) => {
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
  // Release the OS-selected loopback port just before starting the pinned proxy.
  const reservation = createPortReservation();
  reservation.listen(0, loopback);
  await once(reservation, 'listening');
  const inner = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const server = createNoBufferProxy(inner);
  const child = spawn(executable, ['--listen', loopback + ':' + inner, ...args], {
    stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
  });
  delete process.env.PASSWORD;
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    process.stdin.destroy();
    server.close();
    server.closeAllConnections();
    // The proxy owns both ends of the stdio child's pipes; its exit also sends EOF to Node.
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
  child.once('error', () => stop(1));
  child.once('exit', code => stop(code ?? 1));
  server.once('error', err => { console.error('Bridge listener:', err.code); stop(1); });
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));
  // PowerShell holds the other end open. Also stop if the launcher disappears.
  process.stdin.once('end', () => stop(0)).resume();

  for (let attempt = 0; !stopping && attempt < 150; attempt++) {
    const ready = await fetch('http://' + loopback + ':' + inner + '/healthz', {
      redirect: 'manual', signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    await ready?.body?.cancel();
    if (ready?.ok && !stopping) {
      server.listen(Number(port), host);
      return;
    }
    await delay(100);
  }
  if (!stopping) { console.error('OAuth proxy did not become ready.'); stop(1); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run(...process.argv.slice(2));
}
