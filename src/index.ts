import 'dotenv/config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, IncomingMessage, ServerResponse } from 'http';
import { randomUUID } from 'crypto';
import { BotManager } from './BotManager.js';
import { registerTools } from './tools.js';
import { registerResources } from './resources.js';
import { accountManager } from './AccountManager.js';

import { appendFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const PORT = 3456;
const logFile = join(homedir(), 'wilbur-mcp-debug.log');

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

// Auto-connect all saved accounts that have autoConnect set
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
      });
    } catch (err) {
      log(`Auto-connect failed for "${account.name}": ${err}`);
    }
  }
}

autoConnect();

// MCP server — one instance, multiple transports (one per Claude Desktop session)
const mcpServer = new McpServer({ name: 'WilburMCP', version: '1.0.0' });
registerTools(mcpServer, manager);
registerResources(mcpServer, manager);

const transports = new Map<string, StreamableHTTPServerTransport>();

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, mcp-session-id');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/mcp') {
    // Reuse existing session or create a new one
    const sessionId = (req.headers['mcp-session-id'] as string | undefined) ?? randomUUID();
    let transport = transports.get(sessionId);

    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
      transports.set(sessionId, transport);
      transport.onclose = () => { transports.delete(sessionId); };
      await mcpServer.connect(transport);
    }

    // Read body for POST requests
    let body: string | undefined;
    if (req.method === 'POST') {
      body = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString()));
      });
    }

    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

httpServer.listen(PORT, () => {
  log(`WilburMCP HTTP server listening on http://localhost:${PORT}/mcp`);
});

// Also support stdio when Claude Desktop pipes stdin (it doesn't support HTTP transport yet)
if (!process.stdin.isTTY) {
  const stdioServer = new McpServer({ name: 'WilburMCP', version: '1.0.0' });
  registerTools(stdioServer, manager);
  registerResources(stdioServer, manager);
  const stdioTransport = new StdioServerTransport();
  await stdioServer.connect(stdioTransport);
  log('WilburMCP stdio transport connected');
}
