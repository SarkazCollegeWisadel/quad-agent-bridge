import { readFileSync, statSync } from 'node:fs';
import { indexSession, rankSessions, recommendSession } from './session-search.mjs';
import { assertCond } from './store.mjs';

const LIMIT_BYTES = 2 * 1024 * 1024;

export function redactExcerpt(input) {
  if (typeof input !== 'string') return '';
  return input.slice(0, 4096)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9_.-]+|\b(?:gh[pousr]_|github_pat_|sk[-_]|tskey-)[A-Za-z0-9_-]{8,}/gi, '[REDACTED]')
    .replace(/(?:[\w-]*(?:token|secret|password|api[_-]?key|csrf)[\w-]*)["']?\s*[:=]\s*["']?[^\s"',;]{3,}/gi, '[REDACTED]')
    .replace(/(?:https?:\/\/|\b[A-Z]:[\\/]|\\\\|(?:^|[\s"'])(?:~?\/))[\S]+/gi, ' [REDACTED]')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\b(?:[\w-]+\.)+ts\.net\b/gi, '[REDACTED]')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED]')
    .replace(/\b(?:[\da-f]{1,4}:){3}[\da-f:]*|\b1[3-9]\d{9}\b/gi, '[REDACTED]')
    .replace(/\s+/g, ' ').trim().slice(0, 800);
}

function normalizeRow(row, agents) {
  assertCond(row && agents.includes(row.agent) && typeof row.id === 'string' &&
    /^[A-Za-z0-9_.:-]{1,160}$/.test(row.id), 'INVALID_CATALOG_ENTRY');
  const text = Object.fromEntries(['title', 'workspaceTitle', 'project', 'cwd', 'summary', 'recentSnippet', 'taskSubject']
    .map(field => [field, redactExcerpt(row[field])]));
  const updated = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : NaN;
  return { agent: row.agent, id: row.id, ...text, archived: row.archived === true,
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
    alias: Array.isArray(row.alias) ? row.alias.slice(0, 10).map(redactExcerpt) : [] };
}

export function createCatalog(file, agents) {
  let revision;
  let index = [];
  function currentIndex() {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info) {
      revision = undefined;
      index = [];
      return index;
    }
    assertCond(info.isFile() && info.size <= LIMIT_BYTES, 'INVALID_CATALOG');
    const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    if (stamp !== revision) {
      const entries = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      assertCond(Array.isArray(entries) && entries.length <= 2000, 'INVALID_CATALOG');
      const next = entries.map(row => indexSession(normalizeRow(row, agents)));
      assertCond(new Set(next.map(({ item }) => `${item.agent}/${item.id}`)).size === next.length, 'DUPLICATE_CATALOG_ENTRY');
      revision = stamp;
      index = next;
    }
    return index;
  }

  return function search({ query = '', agent, fuzzy = true, limit = 12 } = {}) {
    assertCond(typeof query === 'string' && query.length <= 240 && typeof fuzzy === 'boolean' &&
      Number.isInteger(limit) && limit >= 1 && limit <= 50 && (agent === undefined || agents.includes(agent)), 'INVALID_SEARCH');
    const all = currentIndex();
    const scoped = agent ? all.filter(row => row.item.agent === agent) : all;
    const literal = query.trim();
    const safeQuery = scoped.some(row => row.item.id === literal) ? literal : redactExcerpt(query);
    const results = rankSessions(scoped, safeQuery, fuzzy);
    return { results: results.slice(0, limit), recommendation: recommendSession(results, safeQuery, fuzzy) };
  };
}
