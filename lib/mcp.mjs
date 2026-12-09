import { assertCond, QuadError } from './store.mjs';
import { createCatalog } from './catalog.mjs';
import { createMemoryReader } from './memory-reader.mjs';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = { type: 'string' };
const number = { type: 'integer' };
const array = { type: 'array' };
const boolean = { type: 'boolean' };
const inputs = (properties, required = []) => ({ type: 'object', properties, required });
const definitions = [
  { name: 'quad_send', description: 'Queue a task or reply. Retry with the same requestId to deduplicate.',
    inputSchema: inputs({ fromAgent: string, toAgent: string, taskType: string, requestId: string, kind: string,
      subject: string, body: string, targetSession: string, inReplyTo: string, criteria: array, artifacts: array },
    ['fromAgent', 'subject', 'body']) },
  { name: 'quad_inbox', description: 'List queued or acknowledged messages, filtered by agent and state.',
    inputSchema: inputs({ toAgent: string, fromAgent: string, state: string, limit: number }) },
  { name: 'quad_get', description: 'Read a message and its ordered receipt history.', inputSchema: inputs({ messageId: string }, ['messageId']) },
  { name: 'quad_ack', description: 'Acknowledge a task or attach criterion results. Completed requires all criteria to pass with evidence.',
    inputSchema: inputs({ messageId: string, state: string, actor: string, evidence: string, criteriaResults: array }, ['messageId', 'state']) },
  { name: 'quad_session_search', description: 'Search the configured session catalog and obtain a confirmation recommendation.',
    inputSchema: inputs({ query: string, agent: string, limit: number, fuzzy: boolean }) },
  { name: 'quad_memory_read', description: 'Read-only search or context query against an optional local Streamable HTTP memory MCP server.',
    inputSchema: inputs({ action: string, query: string }, ['query']) },
];

export function supportsProtocol(value) {
  return protocols.includes(value);
}

export function createMcp(cfg, store) {
  const search = createCatalog(cfg.catalogPath, cfg.agents);
  const memoryRead = createMemoryReader(cfg.memoryMcp || null);
  const tools = {
    quad_send(input) {
      const { taskType, toAgent } = input;
      const known = typeof taskType === 'string' && Object.hasOwn(cfg.taskTypes, taskType);
      assertCond(taskType === undefined || known, 'UNKNOWN_TASK_TYPE');
      const assignedAgent = toAgent ?? (known ? cfg.taskTypes[taskType] : null);
      assertCond(cfg.agents.includes(assignedAgent), 'INVALID_TO_AGENT');
      return store.send({ ...input, toAgent: assignedAgent }, taskType ? { taskType, assignedAgent } : null);
    },
    quad_inbox: input => store.list(input),
    quad_get: input => store.get(input.messageId),
    quad_ack: input => store.ack(input),
    quad_session_search: search,
    quad_memory_read: memoryRead,
  };

  return function dispatch(message) {
    const id = message?.id ?? null;
    const success = result => ({ jsonrpc: '2.0', id, result });
    const failure = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!object(message) || message.jsonrpc !== '2.0' || (id !== null && typeof id !== 'string' && !Number.isSafeInteger(id))) {
      return failure(-32600, 'Invalid Request');
    }
    if (!Object.hasOwn(message, 'id') && typeof message.method === 'string') return null;
    if (!Object.hasOwn(message, 'method') && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return null;
    if (typeof message.method !== 'string') return failure(-32600, 'Invalid Request');
    const params = message.params ?? {};
    if (!object(params)) return failure(-32602, 'Invalid params');
    switch (message.method) {
      case 'initialize':
        return success({ protocolVersion: supportsProtocol(params.protocolVersion) ? params.protocolVersion : protocols[0],
          capabilities: { tools: {} }, serverInfo: { name: 'quad-agent-bridge', version: '0.1.0' } });
      case 'ping':
        return success({});
      case 'tools/list':
        return success({ tools: definitions });
      case 'tools/call': {
        if (typeof params.name !== 'string' || !Object.hasOwn(tools, params.name) || !object(params.arguments ?? {})) {
          return failure(-32602, 'Invalid tool or arguments');
        }
        const wrapResult = data => success({ content: [{ type: 'text', text: JSON.stringify(data) }] });
        const wrapError = error => {
          const detail = error instanceof QuadError ? { code: error.code, ...(error.details || {}) } : { code: 'INTERNAL_ERROR' };
          return success({ isError: true, content: [{ type: 'text', text: JSON.stringify(detail) }] });
        };
        try {
          const data = tools[params.name](params.arguments ?? {});
          if (data && typeof data.then === 'function') {
            return data.then(wrapResult, wrapError);
          }
          return wrapResult(data);
        } catch (error) {
          return wrapError(error);
        }
      }
      default:
        return failure(-32601, 'Method not found');
    }
  };
}
