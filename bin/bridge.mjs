import { loadEnvFile } from 'node:process';
import { createInterface } from 'node:readline';
import { loadConfig } from '../lib/config.mjs';
import { QuadStore } from '../lib/store.mjs';
import { bridgeServer } from '../lib/http.mjs';
import { createMcp } from '../lib/mcp.mjs';

async function main() {
  const [transport = 'stdio', configFile] = process.argv.slice(2);
  if (transport !== 'stdio' && transport !== 'http') throw new Error('USE_STDIO_OR_HTTP');
  try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = loadConfig(configFile);
  const store = new QuadStore(config.dbPath, config.agents, { maxHops: config.maxHops });
  if (transport === 'http') {
    const server = bridgeServer(config, store, { token: process.env.QUAD_TOKEN, instance: process.env.QUAD_INSTANCE || '' });
    server.on('error', error => { process.stderr.write(`${error.code || 'HTTP_SERVER_ERROR'}\n`); process.exitCode = 1; store.close(); });
    server.listen(config.port, '127.0.0.1');
    const stop = () => {
      if (!server.listening) return;
      server.close(() => store.close());
      server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }
  const dispatch = createMcp(config, store);
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let reply;
    try {
      reply = line.length <= 131_072 ? await dispatch(JSON.parse(line)) : { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    } catch {
      reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    }
    if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
  store.close();
}

main().catch(error => {
  process.stderr.write(`${/^[A-Z][A-Z_]+$/.test(error.code || error.message) ? (error.code || error.message) : 'BRIDGE_START_FAILED'}\n`);
  process.exitCode = 1;
});
