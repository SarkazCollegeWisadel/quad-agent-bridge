import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MESSAGE_STATES } from './config.mjs';

export class QuadError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.code = code;
    if (details) this.details = details;
  }
}

export function assertCond(ok, code, message) {
  if (!ok) throw new QuadError(code, message);
}

const VALID_STATES = new Set(MESSAGE_STATES);
const VALID_KINDS = new Set(['task', 'review', 'question', 'result', 'evidence', 'notice', 'handoff']);
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_EVIDENCE_BYTES = 32 * 1024;
const CRITERION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const CRITERION_STATUSES = new Set(['passed', 'failed', 'blocked']);

function parseCriteria(items, results = false) {
  const code = results ? 'INVALID_CRITERIA_RESULTS' : 'INVALID_CRITERIA';
  if (items === undefined) return [];
  assertCond(Array.isArray(items) && items.length <= 20, code);
  const ids = new Set();
  return items.map(item => {
    assertCond(item && typeof item.id === 'string' && CRITERION_ID.test(item.id) && !ids.has(item.id), code);
    ids.add(item.id);
    if (results) {
      assertCond(CRITERION_STATUSES.has(item.status) && typeof item.evidence === 'string' &&
        Buffer.byteLength(item.evidence, 'utf8') <= MAX_EVIDENCE_BYTES, code);
      return { id: item.id, status: item.status, evidence: item.evidence.trim() };
    }
    assertCond(typeof item.title === 'string' && item.title.trim() && item.title.length <= 240 &&
      (item.verifyHint === undefined || (typeof item.verifyHint === 'string' && item.verifyHint.length <= 2000)), code);
    return { id: item.id, title: item.title.trim(), ...(item.verifyHint ? { verifyHint: item.verifyHint.trim() } : {}) };
  });
}

const passed = result => result?.status === 'passed' && Boolean(result.evidence?.trim());

export function missingCriteriaIds({ criteria = [], criteriaResults = [] }) {
  const passedIds = new Set(criteriaResults.filter(passed).map(result => result.id));
  return criteria.filter(item => !passedIds.has(item.id)).map(item => item.id);
}

export class QuadStore {
  constructor(dbPath, agents, { maxHops = 3 } = {}) {
    this.agents = new Set(agents);
    this.maxHops = maxHops;
    assertCond(typeof dbPath === 'string' && dbPath.length > 0, 'INVALID_DB_PATH');
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        from_agent TEXT NOT NULL,
        to_agent TEXT NOT NULL,
        target_session TEXT,
        route_key TEXT,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        in_reply_to TEXT,
        state TEXT NOT NULL,
        dispatch_json TEXT,
        evidence TEXT,
        routing_json TEXT,
        criteria_json TEXT,
        criteria_results_json TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_to_state
        ON messages (to_agent, state, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_updated
        ON messages (updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_reply
        ON messages (in_reply_to, from_agent, to_agent, created_at DESC)
        WHERE in_reply_to IS NOT NULL;

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        state TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_message ON events (message_id, seq);

    `);

  }

  close() {
    this.db.close();
  }

  transaction(fn, readOnly = false) {
    this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  send(input, routing = null) {
    assertCond(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_INPUT');
    const fromAgent = String(input.fromAgent || '').toLowerCase();
    const toAgent = String(input.toAgent || '').toLowerCase();
    const kind = String(input.kind || 'task').toLowerCase();
    assertCond(this.agents.has(fromAgent), 'INVALID_FROM_AGENT');
    assertCond(this.agents.has(toAgent), 'INVALID_TO_AGENT');
    assertCond(VALID_KINDS.has(kind), 'INVALID_KIND');

    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    const body = typeof input.body === 'string' ? input.body : '';
    assertCond(subject.length > 0 && subject.length <= 240, 'INVALID_SUBJECT');
    assertCond(body.trim().length > 0 && Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES, 'INVALID_BODY');

    const requestId = input.requestId ? String(input.requestId).trim() : `req-${randomUUID()}`;
    assertCond(REQUEST_ID_RE.test(requestId), 'INVALID_REQUEST_ID');

    const targetSession = input.targetSession || null;
    assertCond(!targetSession || (typeof targetSession === 'string' && targetSession.length <= 160), 'INVALID_TARGET_SESSION');
    const routeKey = input.routeKey ? String(input.routeKey).trim().slice(0, 80) : null;
    const inReplyTo = input.inReplyTo ? String(input.inReplyTo).trim().slice(0, 128) : null;
    const criteria = parseCriteria(input.criteria);
    const criteriaJson = criteria.length ? JSON.stringify(criteria) : null;
    const suppliedHops = input.hopCount ?? 0;
    assertCond(Number.isInteger(suppliedHops) && suppliedHops >= 0 && suppliedHops <= this.maxHops, 'HOP_LIMIT_EXCEEDED');

    const artifacts = Array.isArray(input.artifacts)
      ? input.artifacts.slice(0, 20).map(a => {
          assertCond(a && typeof a.path === 'string' && a.path.length > 0, 'INVALID_ARTIFACT');
          return {
            path: a.path.slice(0, 512),
            ...(typeof a.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(a.sha256) ? { sha256: a.sha256.toLowerCase() } : {}),
          };
        })
      : [];

    const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex');
    const now = Date.now();

    return this.transaction(() => {
      let hopCount = suppliedHops;
      if (inReplyTo) {
        const actionable = kind === 'task' || kind === 'handoff';
        const parent = this.findMessage(inReplyTo);
        assertCond(parent || !actionable, 'PARENT_MESSAGE_NOT_FOUND');
        if (parent) hopCount = Math.max(hopCount, parent.hop_count + Number(actionable));
      }
      assertCond(hopCount <= this.maxHops, 'HOP_LIMIT_EXCEEDED');
      const existing = this.db.prepare('SELECT * FROM messages WHERE request_id = ?').get(requestId);
      if (existing) {
        const artifactsJson = JSON.stringify(artifacts);
        assertCond(
          existing.from_agent === fromAgent &&
            existing.to_agent === toAgent &&
            existing.kind === kind &&
            existing.subject === subject &&
            existing.body_sha256 === bodySha256 &&
            (existing.target_session || null) === targetSession &&
            (existing.route_key || null) === routeKey &&
            (existing.in_reply_to || null) === inReplyTo &&
            existing.criteria_json === criteriaJson && existing.hop_count === hopCount &&
            (safeJson(existing.routing_json, null)?.taskType ?? null) === (routing?.taskType ?? null) &&
            existing.artifacts_json === artifactsJson,
          'REQUEST_ID_CONFLICT'
        );
        return { duplicated: true, message: formatMessage(existing) };
      }

      const id = `msg-${randomUUID()}`;
      this.db.prepare(`
        INSERT INTO messages (
          id, request_id, from_agent, to_agent, target_session, route_key,
          kind, subject, body, body_sha256, artifacts_json, in_reply_to,
          state, routing_json, criteria_json, hop_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `).run(
        id, requestId, fromAgent, toAgent, targetSession, routeKey,
        kind, subject, body, bodySha256, JSON.stringify(artifacts), inReplyTo,
        routing ? JSON.stringify(routing) : null, criteriaJson, hopCount, now, now
      );
      this.db.prepare(
        'INSERT INTO events (message_id, state, actor, detail_json, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(id, 'queued', fromAgent, JSON.stringify({ requestId, toAgent, kind }), now);

      const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
      return { duplicated: false, message: formatMessage(row) };
    });
  }

  ack({ messageId, state, actor, evidence = '', criteriaResults }) {
    assertCond(typeof messageId === 'string' && messageId.length > 0, 'INVALID_MESSAGE_ID');
    assertCond(VALID_STATES.has(state) && state !== 'queued', 'INVALID_ACK_STATE');
    assertCond(typeof evidence === 'string' && Buffer.byteLength(evidence, 'utf8') <= MAX_EVIDENCE_BYTES, 'INVALID_EVIDENCE');
    const updates = parseCriteria(criteriaResults, true);
    const now = Date.now();
    const allowedTransitions = {
      queued: new Set(['dispatched', 'started', 'completed', 'failed']),
      dispatched: new Set(['dispatched', 'started', 'completed', 'failed']),
      started: new Set(['started', 'completed', 'failed']),
      completed: new Set(['completed']),
      failed: new Set(['failed']),
    };

    return this.transaction(() => {
      const row = this.findMessage(messageId);
      assertCond(row, 'MESSAGE_NOT_FOUND');
      actor ??= row.to_agent;
      assertCond(actor === row.to_agent, 'RECEIVER_ACK_REQUIRED');
      const criteria = safeJson(row.criteria_json, []);
      const results = new Map(safeJson(row.criteria_results_json, []).map(result => [result.id, result]));
      const ids = new Set(criteria.map(item => item.id));
      for (const result of updates) {
        assertCond(ids.has(result.id), 'UNKNOWN_CRITERION');
        if (!passed(results.get(result.id)) || passed(result)) results.set(result.id, result);
      }
      const merged = [...results.values()];
      const resultsJson = merged.length ? JSON.stringify(merged) : null;
      assertCond(!resultsJson || Buffer.byteLength(resultsJson, 'utf8') <= MAX_EVIDENCE_BYTES, 'INVALID_CRITERIA_RESULTS');
      if (state === 'completed') {
        const missingIds = missingCriteriaIds({ criteria, criteriaResults: merged });
        if (missingIds.length) throw new QuadError('INCOMPLETE_CRITERIA', 'Acceptance evidence is missing', { missingIds });
      }
      if (row.state === 'completed' && state !== 'completed') {
        throw new QuadError('ALREADY_COMPLETED');
      }
      if (!allowedTransitions[row.state]?.has(state)) {
        throw new QuadError('INVALID_STATE_TRANSITION');
      }
      if (row.state === state && (!evidence || row.evidence === evidence) && row.criteria_results_json === resultsJson) {
        return formatMessage(row);
      }
      this.db.prepare(
        "UPDATE messages SET state = ?, evidence = CASE WHEN ? <> '' THEN ? ELSE evidence END, criteria_results_json = ?, updated_at = ? WHERE id = ? AND state = ?"
      ).run(state, evidence, evidence, resultsJson, now, row.id, row.state);
      this.db.prepare(
        'INSERT INTO events (message_id, state, actor, detail_json, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(row.id, state, String(actor).slice(0, 64), JSON.stringify({ hasEvidence: evidence.length > 0,
        ...(updates.length ? { criteriaIds: updates.map(result => result.id) } : {}) }), now);
      return formatMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id));
    });
  }

  findMessage(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ? OR request_id = ? ORDER BY id = ? DESC LIMIT 1').get(id, id, id);
  }

  get(messageId) {
    assertCond(typeof messageId === 'string' && messageId.length > 0, 'INVALID_MESSAGE_ID');
    const row = this.findMessage(messageId);
    assertCond(row, 'MESSAGE_NOT_FOUND');
    const events = this.db.prepare('SELECT seq, state, actor, detail_json, created_at FROM events WHERE message_id = ? ORDER BY seq ASC').all(row.id);
    return {
      ...formatMessage(row),
      events: events.map(e => ({ seq: e.seq, state: e.state, actor: e.actor, detail: safeJson(e.detail_json, {}), createdAt: e.created_at })),
    };
  }

  taskSnapshot(messageId) {
    return this.transaction(() => {
      const task = this.get(messageId);
      const match = "(m.in_reply_to = ? OR m.in_reply_to = ?)";
      const params = [task.id, task.requestId];
      const lastReply = this.db.prepare(`SELECT MAX(e.seq) AS seq FROM messages m
        JOIN events e ON e.message_id = m.id WHERE ${match}`).get(...params);
      const replies = this.db.prepare(`SELECT m.* FROM messages m WHERE ${match}
        ORDER BY m.created_at DESC, m.id DESC LIMIT 12`).all(...params).reverse().map(formatMessage);
      return { seq: Math.max(task.events.at(-1)?.seq ?? 0, lastReply.seq ?? 0), task, replies };
    }, true);
  }

  list({ toAgent, fromAgent, state, limit = 20 } = {}) {
    const clauses = [];
    const args = [];
    if (toAgent) {
      assertCond(this.agents.has(String(toAgent).toLowerCase()), 'INVALID_TO_AGENT');
      clauses.push('to_agent = ?');
      args.push(String(toAgent).toLowerCase());
    }
    if (fromAgent) {
      assertCond(this.agents.has(String(fromAgent).toLowerCase()), 'INVALID_FROM_AGENT');
      clauses.push('from_agent = ?');
      args.push(String(fromAgent).toLowerCase());
    }
    if (state) {
      assertCond(VALID_STATES.has(String(state).toLowerCase()), 'INVALID_STATE');
      clauses.push('state = ?');
      args.push(String(state).toLowerCase());
    }
    assertCond(Number.isInteger(limit) && limit >= 1 && limit <= 50, 'INVALID_LIMIT');
    const safeLimit = limit;
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM messages ${where} ORDER BY updated_at DESC LIMIT ?`).all(...args, safeLimit);
    return rows.map(formatMessage);
  }

  stats() {
    const rows = this.db.prepare('SELECT to_agent, state, COUNT(*) AS cnt FROM messages GROUP BY to_agent, state').all();
    return rows;
  }
}

function safeJson(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function formatMessage(row) {
  return {
    id: row.id,
    requestId: row.request_id,
    fromAgent: row.from_agent,
    toAgent: row.to_agent,
    targetSession: row.target_session,
    routeKey: row.route_key,
    kind: row.kind,
    subject: row.subject,
    body: row.body,
    bodySha256: row.body_sha256,
    artifacts: safeJson(row.artifacts_json, []),
    inReplyTo: row.in_reply_to,
    ...(row.routing_json ? { routing: safeJson(row.routing_json, null) } : {}),
    ...(row.criteria_json ? { criteria: safeJson(row.criteria_json, []), criteriaResults: safeJson(row.criteria_results_json, []) } : {}),
    hopCount: row.hop_count,
    state: row.state,
    dispatch: safeJson(row.dispatch_json, null),
    evidence: row.evidence || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
