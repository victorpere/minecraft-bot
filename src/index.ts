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
  log(`Unhandled rejection: ${String(reason)}`);
});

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
