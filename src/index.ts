import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { BotManager } from './BotManager.js';
import { registerTools } from './tools.js';
import { registerResources } from './resources.js';
import { accountManager } from './AccountManager.js';

import { appendFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const PORT = 3456;
const logFile = join(homedir(), 'wilbur-mcp-debug.log');

// Truncate log on each start so it doesn't grow unboundedly
writeFileSync(logFile, '');

// Redirect console.error to log file only — keeps terminal clean from protodef noise
console.error = (...args: unknown[]) => {
  appendFileSync(logFile, args.map(String).join(' ') + '\n');
};

// Also filter process.stderr — protodef writes PartialReadError directly there
const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
  const str = typeof chunk === 'string' ? chunk : chunk instanceof Buffer ? chunk.toString() : null;
  if (str?.includes('PartialReadError')) {
    appendFileSync(logFile, str);
    return true;
  }
  return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...args);
}) as typeof process.stderr.write;

function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stderr.write(line);
  appendFileSync(logFile, line);
}

process.on('uncaughtException', (err) => {
  log(`Uncaught exception: ${err.message}\n${err.stack}`);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? `${reason.message}\n${reason.stack}` : String(reason);
  log(`Unhandled rejection: ${msg}`);
});

process.on('exit', (code) => { log(`Process exiting with code ${code}`); });
process.on('SIGTERM', () => { log('Received SIGTERM'); process.exit(0); });
process.on('SIGINT', () => { log('Received SIGINT'); process.exit(0); });

log('WilburMCP process started');

const manager = new BotManager();

function autoConnect() {
  const accounts = accountManager.list();
  for (const account of accounts) {
    if (!account.autoConnect) continue;
    log(`Auto-connecting account "${account.name}" (${account.username})`);
    try {
      manager.connect({
        name: account.name,
        host: account.host,
        port: account.port,
        username: account.username,
        auth: account.auth,
        version: account.version,
        commandPrefix: account.commandPrefix,
        nickname: account.nickname,
      });
    } catch (err) {
      log(`Auto-connect failed for "${account.name}": ${err}`);
    }
  }
}

autoConnect();

// SSE transport: GET /sse opens the event stream, POST /message sends messages
const transports = new Map<string, SSEServerTransport>();

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && req.url === '/sse') {
    const transport = new SSEServerTransport('/message', res);
    transports.set(transport.sessionId, transport);
    transport.onclose = () => transports.delete(transport.sessionId);
    const mcpServer = new McpServer({ name: 'WilburMCP', version: '1.0.0' });
    registerTools(mcpServer, manager);
    registerResources(mcpServer, manager);
    await mcpServer.connect(transport);
    log(`SSE session ${transport.sessionId} opened`);
    return;
  }

  if (req.method === 'POST' && req.url?.startsWith('/message')) {
    const sessionId = new URL(req.url, `http://localhost:${PORT}`).searchParams.get('sessionId') ?? '';
    const transport = transports.get(sessionId);
    if (!transport) { res.writeHead(404); res.end('Unknown session'); return; }
    await transport.handlePostMessage(req, res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

httpServer.listen(PORT, () => {
  log(`WilburMCP SSE server listening — SSE: http://localhost:${PORT}/sse`);
});
