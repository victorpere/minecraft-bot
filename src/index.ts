import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BotManager } from './BotManager.js';
import { registerTools } from './tools.js';
import { registerResources } from './resources.js';

const server = new McpServer({
  name: 'WilburMCP',
  version: '1.0.0',
});

const manager = new BotManager();

registerTools(server, manager);
registerResources(server, manager);

const transport = new StdioServerTransport();
await server.connect(transport);
