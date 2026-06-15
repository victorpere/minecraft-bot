import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BotManager } from './BotManager.js';
import { registerTools } from './tools.js';
import { registerResources } from './resources.js';

import { appendFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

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

process.on('exit', (code) => {
  log(`Process exiting with code ${code}`);
});

process.on('SIGTERM', () => { log('Received SIGTERM'); process.exit(0); });
process.on('SIGINT', () => { log('Received SIGINT'); process.exit(0); });

log('WilburMCP process started');

const server = new McpServer({
  name: 'WilburMCP',
  version: '1.0.0',
});

const manager = new BotManager();

registerTools(server, manager);
registerResources(server, manager);

const transport = new StdioServerTransport();
await server.connect(transport);
