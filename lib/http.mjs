import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createMcp, supportsProtocol } from './mcp.mjs';
import { QuadError } from './store.mjs';
import { createTaskWaiter, parseWaitQuery } from './task-wait.mjs';

const MAX_REQUEST = 128 * 1024;

function respond(res, code, data, headers = {}) {
  res.writeHead(code, { 'cache-control': 'no-store', ...(data === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), ...headers });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

async function parseBody(req) {
  const chunks = [];
  let count = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    count += chunk.length;
    if (count > MAX_REQUEST) {
      req.resume();
      throw new QuadError('BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function bridgeServer(cfg, store, { token, instance = '' }) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(token)) throw new Error('SET_QUAD_TOKEN');
  const expected = Buffer.from(`Bearer ${token}`);
  const dispatch = createMcp(cfg, store);
  const waiter = createTaskWaiter(store);
  const server = createServer(async (req, res) => {
    const port = server.address().port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host) || (req.headers.origin !== undefined && !cfg.allowedOrigins.includes(req.headers.origin))) {
      respond(res, 403, { error: 'ORIGIN_REJECTED' });
      return;
    }
    try {
      const url = new URL(req.url, `http://${hosts[0]}`);
      if (url.pathname === '/health' && req.method === 'GET') {
        respond(res, 200, { ok: true, service: 'quad-agent-bridge', instance });
        return;
      }
      const authorization = Buffer.from(req.headers.authorization || '');
      if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        respond(res, 401, { error: 'AUTH_REQUIRED' }, { 'www-authenticate': 'Bearer' });
        return;
      }
      if (url.pathname === '/wait' && req.method === 'GET') {
        const cancel = new AbortController();
        res.once('close', () => cancel.abort());
        const result = await waiter.wait(parseWaitQuery(url.searchParams), cancel.signal);
        if (!cancel.signal.aborted) respond(res, 200, result);
        return;
      }
      if (url.pathname !== '/mcp') { respond(res, 404, { error: 'NOT_FOUND' }); return; }
      if (req.method !== 'POST') {
        respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
        return;
      }
      const protocol = req.headers['mcp-protocol-version'];
      if (protocol !== undefined && !supportsProtocol(protocol)) {
        respond(res, 400, { error: 'UNSUPPORTED_PROTOCOL_VERSION' });
        return;
      }
      if (String(req.headers['content-type']).split(';')[0].trim().toLowerCase() !== 'application/json') {
        respond(res, 415, { error: 'JSON_REQUIRED' });
        return;
      }
      const reply = await dispatch(await parseBody(req));
      if (reply === null) respond(res, 202);
      else respond(res, reply.error?.code === -32600 ? 400 : 200, reply);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof SyntaxError) respond(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      else if (error instanceof QuadError) respond(res, { MESSAGE_NOT_FOUND: 404, WAIT_CAPACITY_REACHED: 429, BODY_TOO_LARGE: 413 }[error.code] ?? 400,
        { error: error.code }, error.code === 'BODY_TOO_LARGE' ? { connection: 'close' } : {});
      else respond(res, 500, { error: 'INTERNAL_ERROR' });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 8_000;
  return server;
}
