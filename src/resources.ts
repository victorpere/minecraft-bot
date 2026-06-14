import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BotManager } from './BotManager.js';

export function registerResources(server: McpServer, manager: BotManager): void {
  // List resource: all bots
  server.resource(
    'bots',
    'bot://bots',
    { description: 'List of all connected bots' },
    async () => {
      const bots = manager.list();
      return {
        contents: [{
          uri: 'bot://bots',
          mimeType: 'application/json',
          text: JSON.stringify(bots, null, 2),
        }],
      };
    }
  );

  // Per-bot event log
  const eventTemplate = new ResourceTemplate('bot://{name}/events', { list: undefined });
  server.resource(
    'bot-events',
    eventTemplate,
    { description: 'Live event log for a specific bot (chat, health, commands, errors)' },
    async (uri, { name }) => {
      try {
        const botName = Array.isArray(name) ? name[0] : name;
        const events = manager.getEvents(botName, 100);
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(events, null, 2),
          }],
        };
      } catch (e) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'text/plain',
            text: `Error: ${(e as Error).message}`,
          }],
        };
      }
    }
  );

  // Per-bot status
  const statusTemplate = new ResourceTemplate('bot://{name}/status', { list: undefined });
  server.resource(
    'bot-status',
    statusTemplate,
    { description: 'Current status (position, health, food, held item) for a specific bot' },
    async (uri, { name }) => {
      try {
        const botName = Array.isArray(name) ? name[0] : name;
        const status = manager.getStatus(botName);
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(status, null, 2),
          }],
        };
      } catch (e) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'text/plain',
            text: `Error: ${(e as Error).message}`,
          }],
        };
      }
    }
  );

  // Per-bot inventory
  const inventoryTemplate = new ResourceTemplate('bot://{name}/inventory', { list: undefined });
  server.resource(
    'bot-inventory',
    inventoryTemplate,
    { description: 'Current inventory contents for a specific bot' },
    async (uri, { name }) => {
      try {
        const botName = Array.isArray(name) ? name[0] : name;
        const items = manager.listInventory(botName);
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(items, null, 2),
          }],
        };
      } catch (e) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'text/plain',
            text: `Error: ${(e as Error).message}`,
          }],
        };
      }
    }
  );
}
