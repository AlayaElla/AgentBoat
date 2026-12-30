import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { root } from './media-store.mjs';
import { audit, createHandler, routingConfig } from './stdio-server.mjs';
import { createEventsEngine } from './events-engine.mjs';

export async function createHttpServer({ internalToken, env = process.env, home = root,
  auditFile = env.DOT_MCP_AUDIT_FILE || path.join(home, 'dot-mcp-audit.jsonl'), ...options } = {}) {
  if (!internalToken) throw Error('Internal authorization required');
  const expected = Buffer.from('Bearer ' + internalToken);
  const config = await routingConfig(env, home).catch(() => ({}));
  const events = createEventsEngine({ env, home, sender: config.selfAlias, ...options,
    audit(entry) {
      try { audit(auditFile, entry); } catch { console.error('Events audit unavailable.'); }
    } });
  const handle = createHandler({ env, home, auditFile, ...options, events });
  const limit = 21 * 1024 ** 2; // keep support for hydrated image tools
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.writeHead(401).end();
    if (req.url.split('?')[0] !== '/mcp') return res.writeHead(404).end();
    if (req.method === 'DELETE') return res.writeHead(204).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST, DELETE' }).end();
    const oversized = () => {
      // Drain without retaining bytes. Closing during upload can turn a 413 into a TCP reset.
      req.resume();
      res.writeHead(413).end();
    };
    if (Number(req.headers['content-length']) > limit) return oversized();
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) return oversized();
        chunks.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString());
      const response = await handle(message);
      if (!response) return res.writeHead(202).end();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
      }));
    }
  });
  server.once('close', events.close);
  return server;
}
