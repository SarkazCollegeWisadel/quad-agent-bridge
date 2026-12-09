import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const MESSAGE_STATES = Object.freeze(['queued', 'dispatched', 'started', 'completed', 'failed']);
const name = /^[a-z][a-z0-9_-]{0,31}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const readJson = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export function loadConfig(file = process.env.QUAD_CONFIG || 'config.json') {
  const config = readJson(file);
  const folder = dirname(resolve(file));
  const absolute = (key, fallback) => resolve(folder, config[key] || fallback);
  const routing = readJson(absolute('routing', 'routing.json'));
  const agents = routing.agents;
  const maxHops = routing.maxHops ?? 3;
  if (!Array.isArray(agents) || !agents.length || agents.length > 50 || !agents.every(agent => typeof agent === 'string' && name.test(agent)) ||
      new Set(agents).size !== agents.length || !object(routing.taskTypes) ||
      Object.entries(routing.taskTypes).some(([type, agent]) => !name.test(type) || !agents.includes(agent)) ||
      !Number.isInteger(maxHops) || maxHops < 0 || maxHops > 16) throw new Error('INVALID_ROUTING_CONFIG');
  const port = config.http?.port ?? 8793;
  const allowedOrigins = config.http?.allowedOrigins ?? [];
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Array.isArray(allowedOrigins) ||
      !allowedOrigins.every(origin => typeof origin === 'string' && /^https?:\/\//.test(origin) && new URL(origin).origin === origin)) {
    throw new Error('INVALID_HTTP_CONFIG');
  }
  let memoryMcp = null;
  if (config.memoryMcp !== undefined && config.memoryMcp !== null) {
    if (!object(config.memoryMcp) || typeof config.memoryMcp.url !== 'string' || !/^https?:\/\//.test(config.memoryMcp.url)) {
      throw new Error('INVALID_MEMORY_MCP_CONFIG');
    }
    new URL(config.memoryMcp.url);
    const timeoutMs = config.memoryMcp.timeoutMs ?? 8000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000) {
      throw new Error('INVALID_MEMORY_MCP_CONFIG');
    }
    memoryMcp = {
      url: config.memoryMcp.url,
      tokenEnv: typeof config.memoryMcp.tokenEnv === 'string' ? config.memoryMcp.tokenEnv : '',
      tokenFile: typeof config.memoryMcp.tokenFile === 'string' && config.memoryMcp.tokenFile.trim()
        ? resolve(folder, config.memoryMcp.tokenFile) : '',
      searchTool: typeof config.memoryMcp.searchTool === 'string' && config.memoryMcp.searchTool.trim()
        ? config.memoryMcp.searchTool.trim() : 'memory_search',
      contextTool: typeof config.memoryMcp.contextTool === 'string' && config.memoryMcp.contextTool.trim()
        ? config.memoryMcp.contextTool.trim() : 'memory_context',
      timeoutMs,
    };
  }
  return { agents, taskTypes: routing.taskTypes, maxHops, port, allowedOrigins, memoryMcp,
    dbPath: absolute('database', 'var/queue.sqlite'), catalogPath: absolute('catalog', 'var/sessions.json') };
}
