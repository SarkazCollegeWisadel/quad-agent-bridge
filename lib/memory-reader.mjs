import { readFileSync } from 'node:fs';
import { QuadError } from './store.mjs';

const DEFAULT_TIMEOUT_MS = 8_000;

function readToken(memoryMcp) {
  if (typeof memoryMcp.tokenEnv === 'string' && memoryMcp.tokenEnv.trim()) {
    const val = String(process.env[memoryMcp.tokenEnv.trim()] || '').trim();
    if (val) return val;
  }
  if (typeof memoryMcp.tokenFile === 'string' && memoryMcp.tokenFile.trim()) {
    try {
      const val = readFileSync(memoryMcp.tokenFile.trim(), 'utf8').trim();
      if (val) return val;
    } catch {
      throw new QuadError('MEMORY_TOKEN_MISSING');
    }
  }
  throw new QuadError('MEMORY_TOKEN_MISSING');
}

export function createMemoryReader(memoryMcp) {
  return async function quadMemoryRead(input = {}) {
    if (!memoryMcp) throw new QuadError('MEMORY_NOT_CONFIGURED');
    const action = input.action ?? 'search';
    if (action !== 'search' && action !== 'context') {
      throw new QuadError('INVALID_MEMORY_ACTION', { allowed: ['search', 'context'] });
    }
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query || query.length > 2000) {
      throw new QuadError('INVALID_MEMORY_QUERY');
    }

    const token = readToken(memoryMcp);
    const toolName = action === 'context'
      ? (memoryMcp.contextTool || 'memory_context')
      : (memoryMcp.searchTool || 'memory_search');
    const timeoutMs = memoryMcp.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    let response;
    try {
      response = await fetch(memoryMcp.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: toolName, arguments: { query } },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new QuadError('MEMORY_UPSTREAM_UNREACHABLE');
    }

    if (!response.ok) {
      throw new QuadError('MEMORY_UPSTREAM_ERROR', { status: response.status });
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new QuadError('MEMORY_UPSTREAM_INVALID_JSON');
    }
    if (payload?.error || payload?.result?.isError) {
      throw new QuadError('MEMORY_UPSTREAM_ERROR', { upstream: payload?.error?.message || 'TOOL_ERROR' });
    }
    const text = payload?.result?.content?.find(item => item?.type === 'text')?.text ?? '';
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* plain text context packet */ }
    return {
      action,
      tool: toolName,
      query,
      ...(parsed !== null ? { data: parsed } : { text }),
    };
  };
}
