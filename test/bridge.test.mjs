import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createCatalog } from '../lib/catalog.mjs';
import { bridgeServer } from '../lib/http.mjs';
import { createMcp } from '../lib/mcp.mjs';
import { QuadStore } from '../lib/store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'quad-test-'));
  const cfg = { agents: ['planner', 'builder', 'runner'], taskTypes: { design: 'planner', implementation: 'builder' },
    maxHops: 2, allowedOrigins: [], dbPath: join(root, 'queue.sqlite'), catalogPath: join(root, 'sessions.json') };
  const store = new QuadStore(cfg.dbPath, cfg.agents, { maxHops: cfg.maxHops });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { cfg, store, root };
}

const base = { requestId: 'fixture-task', fromAgent: 'planner', toAgent: 'builder', subject: 'Build demo', body: 'Assemble a sample.' };
const protocol = '2025-11-25';
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const tool = (name, args) => rpc(1, 'tools/call', { name, arguments: args });
const decode = response => JSON.parse(response.result.content[0].text);

test('WAL queue deduplicates retries and gates completion on evidence from the assignee', t => {
  const { store, cfg } = fixture(t);
  const request = {...base, criteria: [{ id: 'C1', title: 'Sample builds' }, { id: 'C2', title: 'Sample runs' }] };
  const first = store.send(request);
  const peer = new QuadStore(cfg.dbPath, cfg.agents, { maxHops: cfg.maxHops });
  try {
    assert.equal(peer.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(peer.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(peer.send(request).duplicated, true);
    assert.throws(() => peer.send({ ...request, body: 'Different' }), { code: 'REQUEST_ID_CONFLICT' });
    const messageId = first.message.id;
    assert.throws(() => peer.ack({ messageId, state: 'completed', actor: 'planner' }), { code: 'RECEIVER_ACK_REQUIRED' });
    assert.throws(() => peer.ack({ messageId, state: 'completed' }), { code: 'INCOMPLETE_CRITERIA' });
    peer.ack({ messageId, state: 'started', criteriaResults: [{ id: 'C1', status: 'passed', evidence: 'Build exited successfully' }] });
    assert.equal(store.get(messageId).state, 'started');
    const finish = { messageId, state: 'completed', criteriaResults: [{ id: 'C2', status: 'passed', evidence: 'Fixture ran' }] };
    assert.equal(peer.ack(finish).state, 'completed');
    const seq = store.taskSnapshot(messageId).seq;
    peer.ack(finish);
    assert.equal(store.taskSnapshot(messageId).seq, seq);
    assert.throws(() => peer.ack({ messageId, state: 'failed' }), { code: 'ALREADY_COMPLETED' });
  } finally { peer.close(); }
});

test('MCP routes unspecified destinations, permits explicit agents, and caps handoff chains', t => {
  const { store, cfg } = fixture(t);
  const mcp = createMcp(cfg, store);
  const packet = { ...base, toAgent: undefined, taskType: 'implementation' };
  const { message } = decode(mcp(tool('quad_send', packet)));
  assert.equal(message.toAgent, 'builder');
  assert.equal(message.routing.taskType, 'implementation');
  const child = decode(mcp(tool('quad_send', { ...packet, toAgent: 'runner', inReplyTo: message.id, requestId: 'child' }))).message;
  assert.equal(child.hopCount, 1);
  assert.equal(child.toAgent, 'runner');
  const grandchild = store.send({ ...base, inReplyTo: child.id, requestId: 'grandchild' }).message;
  assert.throws(() => store.send({ ...base, inReplyTo: grandchild.id, requestId: 'one-hop-too-many' }), { code: 'HOP_LIMIT_EXCEEDED' });
  assert.ok(mcp(tool('quad_send', { ...packet, requestId: 'unknown', taskType: 'unknown' })).result.isError);
  assert.equal(decode(mcp(tool('quad_get', { messageId: message.id }))).events[0].state, 'queued');
});

test('catalog ranks CJK and English, scopes the index, redacts excerpts, and refreshes on replacement', t => {
  const { cfg } = fixture(t);
  const secret = randomBytes(22).toString('hex');
  const original = [
    { agent: 'planner', id: 'sample-plan-a', title: '发布清单 Release checklist', cwd: 'examples/release',
      recentSnippet: `回归测试记录 Bearer ${secret}`, summary: `password=${secret} release notes` },
    { agent: 'runner', id: 'sample-plan-b', title: '发布清单 Release checklist', cwd: 'examples/release' },
    { agent: 'builder', id: 'sample-build-a', title: 'Cache parser', cwd: 'examples/cache' },
  ];
  writeFileSync(cfg.catalogPath, JSON.stringify(original));
  const search = createCatalog(cfg.catalogPath, cfg.agents);
  const tied = search({ query: '发布清单' });
  assert.equal(tied.recommendation.needsConfirmation, true);
  assert.equal(tied.results.length, 2);
  const typo = search({ query: 'relese checklst', agent: 'planner' });
  assert.equal(typo.results[0].id, 'sample-plan-a');
  const snippet = search({ query: '回归测试', agent: 'planner' });
  assert.match(snippet.results[0].snippet, /\[REDACTED\]/);
  assert.ok(!JSON.stringify(snippet).includes(secret));
  assert.equal(search({ query: 'examples cache', agent: 'builder' }).results[0].id, 'sample-build-a');
  writeFileSync(cfg.catalogPath, JSON.stringify(original.slice(1)));
  assert.deepEqual(search({ query: '发布清单', agent: 'planner' }).results, []);
});

test('Streamable HTTP handles MCP, credential checks, and /wait across SQLite handles', async t => {
  // Close handles in test order so temporary data is released on Windows.
  const root = mkdtempSync(join(tmpdir(), 'quad-http-test-'));
  const token = randomBytes(32).toString('base64url');
  const cfg = { agents: ['planner', 'builder'], taskTypes: { implementation: 'builder' },
    allowedOrigins: [], dbPath: join(root, 'queue.sqlite'), catalogPath: join(root, 'sessions.json') };
  const store = new QuadStore(cfg.dbPath, cfg.agents);
  const peer = new QuadStore(cfg.dbPath, cfg.agents);
  const server = bridgeServer(cfg, store, { token });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    peer.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const authorization = `Bearer ${token}`;
  const headers = { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocol };
  const request = (body, extra = {}) => fetch(`${url}/mcp`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.equal((await request(rpc(1, 'tools/list'), { authorization: '' })).status, 401);
  assert.equal((await request(rpc(1, 'tools/list'), { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request(rpc(1, 'tools/list'), { 'mcp-protocol-version': 'unsupported' })).status, 400);
  assert.equal((await fetch(`${url}/mcp`, { headers })).status, 405);
  const initialized = await (await request(rpc(1, 'initialize', { protocolVersion: protocol }))).json();
  assert.equal(initialized.result.protocolVersion, protocol);
  assert.equal((await request({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const queued = decode(await (await request(tool('quad_send', base))).json()).message;
  const initial = await (await fetch(`${url}/wait?messageId=${queued.id}&timeout=0`, { headers })).json();
  const waiting = fetch(`${url}/wait?messageId=${queued.id}&afterSeq=${initial.seq}&timeout=5`, { headers });
  peer.send({ ...base, fromAgent: 'builder', toAgent: 'planner', inReplyTo: queued.id, kind: 'result', requestId: 'reply-fixture' });
  const update = await (await waiting).json();
  assert.equal(update.timedOut, false);
  assert.ok(update.seq > initial.seq);
  assert.equal(update.replies[0].requestId, 'reply-fixture');
  const unchanged = await (await fetch(`${url}/wait?messageId=${queued.id}&afterSeq=${update.seq}&timeout=1`, { headers })).json();
  assert.equal(unchanged.timedOut, true);
  assert.equal((await fetch(`${url}/wait?messageId=${queued.id}`)).status, 401);
});

test('stdio emits only newline-delimited MCP responses', async t => {
  const { root } = fixture(t);
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ database: 'stdio.sqlite' }));
  writeFileSync(join(root, 'routing.json'), JSON.stringify({ agents: ['planner'], taskTypes: {} }));
  const command = fileURLToPath(new URL('../bin/bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [command, 'stdio', config], { cwd: root, windowsHide: true });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stdin.end([rpc(1, 'initialize', { protocolVersion: '2025-06-18' }),
    { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc(2, 'tools/list')].map(value => JSON.stringify(value)).join('\n') + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  const replies = Buffer.concat(chunks).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), [1, 2]);
  assert.ok(replies[1].result.tools.some(entry => entry.name === 'quad_ack'));
});

test('quad_memory_read forwards read-only search/context over Streamable HTTP and fails closed when unconfigured', async t => {
  const { store, cfg, root } = fixture(t);
  const unconfigured = createMcp(cfg, store);
  const errReply = await unconfigured(tool('quad_memory_read', { query: 'study desk' }));
  assert.equal(errReply.result.isError, true);
  assert.equal(decode(errReply).code, 'MEMORY_NOT_CONFIGURED');

  const memToken = randomBytes(20).toString('base64url');
  const tokenFile = join(root, 'mem.token');
  writeFileSync(tokenFile, `${memToken}\n`, 'utf8');

  let seenAuth = '';
  const mockMemory = createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const toolName = body.params?.name;
      const query = body.params?.arguments?.query;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (toolName === 'memory_search') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ results: [{ id: 'desk', query }] }) }] } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `[context] ${query}` }] } }));
      }
    });
  });
  t.after(async () => {
    mockMemory.closeAllConnections();
    await new Promise(resolve => mockMemory.close(resolve));
  });
  mockMemory.listen(0, '127.0.0.1');
  await once(mockMemory, 'listening');

  const memCfg = {
    ...cfg,
    memoryMcp: {
      url: `http://127.0.0.1:${mockMemory.address().port}/mcp`,
      tokenFile,
      searchTool: 'memory_search',
      contextTool: 'memory_context',
      timeoutMs: 5000,
    },
  };
  const mcp = createMcp(memCfg, store);
  const searchReply = await mcp(tool('quad_memory_read', { action: 'search', query: '学习台' }));
  assert.equal(searchReply.result.isError, undefined);
  assert.equal(seenAuth, `Bearer ${memToken}`);
  assert.equal(decode(searchReply).data.results[0].id, 'desk');

  const ctxReply = await mcp(tool('quad_memory_read', { action: 'context', query: '学习台' }));
  assert.equal(ctxReply.result.isError, undefined);
  assert.equal(decode(ctxReply).text, '[context] 学习台');
});
