import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BotManager } from './BotManager.js';
import { accountManager } from './AccountManager.js';

export function registerTools(server: McpServer, manager: BotManager): void {

  // ── Accounts ─────────────────────────────────────────────────────────────────

  server.tool(
    'save_account',
    'Save a named account profile (username, auth mode, default server) for quick re-use',
    {
      account: z.string().describe('Profile name, e.g. "wilbur" or "victormines"'),
      username: z.string().describe('Minecraft username or Microsoft email'),
      auth: z.enum(['offline', 'microsoft']).default('microsoft'),
      host: z.string().describe('Default server hostname or IP'),
      port: z.number().default(25565),
      version: z.string().optional(),
      command_prefix: z.string().default('!'),
    },
    async ({ account, username, auth, host, port, version, command_prefix }) => {
      accountManager.save(account, { username, auth, host, port, version, commandPrefix: command_prefix });
      return { content: [{ type: 'text', text: `Account "${account}" saved (${username}, ${auth}).` }] };
    }
  );

  server.tool(
    'list_accounts',
    'List all saved account profiles',
    {},
    async () => {
      const accounts = accountManager.list();
      if (accounts.length === 0) return { content: [{ type: 'text', text: 'No saved accounts. Use save_account to add one.' }] };
      const text = accounts.map((a) =>
        `• ${a.name}: ${a.username} (${a.auth}) → ${a.host}:${a.port}${a.version ? ` [${a.version}]` : ''}`
      ).join('\n');
      return { content: [{ type: 'text', text }] };
    }
  );

  server.tool(
    'remove_account',
    'Remove a saved account profile',
    { account: z.string() },
    async ({ account }) => {
      const removed = accountManager.remove(account);
      return { content: [{ type: 'text', text: removed ? `Account "${account}" removed.` : `No account named "${account}".` }] };
    }
  );

  // ── Connection ──────────────────────────────────────────────────────────────

  server.tool(
    'connect_bot',
    'Connect a new Minecraft bot. Provide an account profile name OR individual connection params (params override profile values).',
    {
      name: z.string().describe('Unique name for this bot instance'),
      account: z.string().optional().describe('Saved account profile name (from save_account). Fills in username/auth/host/port/version if not provided.'),
      host: z.string().optional().describe('Minecraft server hostname or IP (overrides profile)'),
      port: z.number().optional().describe('Server port (overrides profile, default 25565)'),
      username: z.string().optional().describe('Bot username (overrides profile)'),
      auth: z.enum(['offline', 'microsoft']).optional().describe('Auth mode (overrides profile)'),
      version: z.string().optional().describe('Minecraft version (overrides profile)'),
      command_prefix: z.string().optional().describe('Prefix for in-game chat commands (default "!")'),
    },
    async ({ name, account, host, port, username, auth, version, command_prefix }) => {
      try {
        const profile = account ? accountManager.get(account) : null;
        if (account && !profile) {
          return { content: [{ type: 'text', text: `No saved account named "${account}". Use list_accounts to see available profiles.` }], isError: true };
        }
        const resolvedHost = host ?? profile?.host;
        const resolvedUsername = username ?? profile?.username;
        if (!resolvedHost) return { content: [{ type: 'text', text: 'host is required (or use an account profile with a default host).' }], isError: true };
        if (!resolvedUsername) return { content: [{ type: 'text', text: 'username is required (or use an account profile).' }], isError: true };
        manager.connect({
          name,
          host: resolvedHost,
          port: port ?? profile?.port ?? 25565,
          username: resolvedUsername,
          auth: auth ?? profile?.auth ?? 'offline',
          version: version ?? profile?.version,
          commandPrefix: command_prefix ?? profile?.commandPrefix ?? '!',
        });
        return { content: [{ type: 'text', text: `Bot "${name}" connecting to ${resolvedHost} as ${resolvedUsername}. Watch get_events for the spawn event.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'disconnect_bot',
    'Disconnect and remove a bot',
    { name: z.string() },
    async ({ name }) => {
      try {
        manager.disconnect(name);
        return { content: [{ type: 'text', text: `Bot "${name}" disconnected.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'list_bots',
    'List all active bot instances',
    {},
    async () => {
      const bots = manager.list();
      if (bots.length === 0) return { content: [{ type: 'text', text: 'No bots connected.' }] };
      const text = bots.map((b) => `• ${b.name} — ${b.host}:${b.port} [${b.connected ? 'connected' : 'disconnected'}]`).join('\n');
      return { content: [{ type: 'text', text }] };
    }
  );

  server.tool(
    'get_bot_status',
    'Get health, position, food, and other stats for a bot',
    { name: z.string() },
    async ({ name }) => {
      try {
        const status = manager.getStatus(name);
        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Events ──────────────────────────────────────────────────────────────────

  server.tool(
    'get_events',
    'Get recent events (chat, health changes, commands, etc.) for a bot',
    {
      name: z.string(),
      limit: z.number().default(50).describe('Number of recent events to return (max 200)'),
    },
    async ({ name, limit }) => {
      try {
        const events = manager.getEvents(name, limit);
        if (events.length === 0) return { content: [{ type: 'text', text: 'No events yet.' }] };
        const text = events.map((e) => `[${e.timestamp}] ${e.type}: ${JSON.stringify(e.data)}`).join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Chat ────────────────────────────────────────────────────────────────────

  server.tool(
    'send_chat',
    'Send a public chat message',
    { name: z.string(), message: z.string() },
    async ({ name, message }) => {
      try {
        manager.chat(name, message);
        return { content: [{ type: 'text', text: 'Message sent.' }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'send_whisper',
    'Send a private message to a player',
    { name: z.string(), target: z.string(), message: z.string() },
    async ({ name, target, message }) => {
      try {
        manager.whisper(name, target, message);
        return { content: [{ type: 'text', text: `Whisper sent to ${target}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Navigation ──────────────────────────────────────────────────────────────

  server.tool(
    'goto_position',
    'Navigate the bot to specific coordinates using pathfinding',
    {
      name: z.string(),
      x: z.number(),
      y: z.number(),
      z: z.number(),
    },
    async ({ name, x, y, z }) => {
      try {
        // Fire-and-forget: pathfinding runs in the background to avoid MCP timeout on long routes
        manager.gotoPosition(name, x, y, z).catch(() => {});
        return { content: [{ type: 'text', text: `Navigating to ${x} ${y} ${z}. Check get_bot_status for current position.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'goto_entity',
    'Navigate the bot near a named entity or player',
    {
      name: z.string(),
      entity_name: z.string().describe('Entity name or player username'),
      range: z.number().default(2).describe('How close to get (blocks)'),
    },
    async ({ name, entity_name, range }) => {
      try {
        // Fire-and-forget: pathfinding runs in the background to avoid MCP timeout on long routes
        manager.gotoNearEntity(name, entity_name, range).catch(() => {});
        return { content: [{ type: 'text', text: `Navigating toward ${entity_name}. Check get_bot_status for current position.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'follow_entity',
    'Continuously follow a player or entity, updating the path as they move',
    {
      name: z.string(),
      entity_name: z.string().describe('Player username or entity type'),
      range: z.number().default(3).describe('How close to stay in blocks'),
    },
    async ({ name, entity_name, range }) => {
      try {
        manager.followEntity(name, entity_name, range);
        return { content: [{ type: 'text', text: `Following ${entity_name}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'stop_navigation',
    'Stop the bot\'s current pathfinding and clear movement controls',
    { name: z.string() },
    async ({ name }) => {
      try {
        manager.stopNavigation(name);
        return { content: [{ type: 'text', text: 'Navigation stopped.' }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'look_at',
    'Make the bot look at a specific position',
    { name: z.string(), x: z.number(), y: z.number(), z: z.number() },
    async ({ name, x, y, z }) => {
      try {
        manager.lookAt(name, x, y, z);
        return { content: [{ type: 'text', text: `Looking at ${x} ${y} ${z}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_control_state',
    'Set a raw movement control (forward/back/left/right/jump/sprint/sneak)',
    {
      name: z.string(),
      control: z.enum(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']),
      state: z.boolean(),
    },
    async ({ name, control, state }) => {
      try {
        manager.setControlState(name, control, state);
        return { content: [{ type: 'text', text: `Control "${control}" set to ${state}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'clear_controls',
    'Stop all movement by clearing control states',
    { name: z.string() },
    async ({ name }) => {
      try {
        manager.clearControls(name);
        return { content: [{ type: 'text', text: 'All controls cleared.' }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── World ───────────────────────────────────────────────────────────────────

  server.tool(
    'find_blocks',
    'Find nearby blocks of a given type',
    {
      name: z.string(),
      block_name: z.string().describe('Block name, e.g. "diamond_ore", "oak_log"'),
      max_distance: z.number().default(32),
      count: z.number().default(10).describe('Max number of results'),
    },
    async ({ name, block_name, max_distance, count }) => {
      try {
        const results = manager.findBlocks(name, block_name, max_distance, count);
        if (results.length === 0) return { content: [{ type: 'text', text: `No ${block_name} found within ${max_distance} blocks.` }] };
        const text = results.map((p) => `(${p.x}, ${p.y}, ${p.z})`).join('\n');
        return { content: [{ type: 'text', text: `Found ${results.length} ${block_name}:\n${text}` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_block_at',
    'Get the block type at specific coordinates',
    { name: z.string(), x: z.number(), y: z.number(), z: z.number() },
    async ({ name, x, y, z }) => {
      try {
        const block = manager.getBlockAt(name, x, y, z);
        if (!block) return { content: [{ type: 'text', text: 'No block data at that position (chunk may not be loaded).' }] };
        return { content: [{ type: 'text', text: JSON.stringify(block, null, 2) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_nearby_entities',
    'List entities near the bot',
    {
      name: z.string(),
      max_distance: z.number().default(16),
    },
    async ({ name, max_distance }) => {
      try {
        const entities = manager.getNearbyEntities(name, max_distance);
        if (entities.length === 0) return { content: [{ type: 'text', text: 'No entities nearby.' }] };
        const text = entities.map((e) => `${e.name} (${e.type}) @ ${e.x},${e.y},${e.z} — ${e.distance} blocks`).join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Digging ─────────────────────────────────────────────────────────────────

  server.tool(
    'dig_block',
    'Dig (break) the block at the given coordinates',
    { name: z.string(), x: z.number(), y: z.number(), z: z.number() },
    async ({ name, x, y, z }) => {
      try {
        await manager.digBlock(name, x, y, z);
        return { content: [{ type: 'text', text: `Block at ${x} ${y} ${z} dug successfully.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'stop_digging',
    'Stop the current digging operation',
    { name: z.string() },
    async ({ name }) => {
      try {
        manager.stopDigging(name);
        return { content: [{ type: 'text', text: 'Digging stopped.' }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Building ────────────────────────────────────────────────────────────────

  server.tool(
    'place_block',
    'Place a block against a face of an existing block',
    {
      name: z.string(),
      x: z.number().describe('Reference block X'),
      y: z.number().describe('Reference block Y'),
      z: z.number().describe('Reference block Z'),
      face: z.enum(['top', 'bottom', 'north', 'south', 'east', 'west']).describe('Face to place against'),
    },
    async ({ name, x, y, z, face }) => {
      try {
        await manager.placeBlock(name, x, y, z, face);
        return { content: [{ type: 'text', text: `Block placed on ${face} face of ${x} ${y} ${z}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  // ── Inventory ───────────────────────────────────────────────────────────────

  server.tool(
    'list_inventory',
    'List all items in the bot\'s inventory',
    { name: z.string() },
    async ({ name }) => {
      try {
        const items = manager.listInventory(name);
        if (items.length === 0) return { content: [{ type: 'text', text: 'Inventory is empty.' }] };
        const text = items.map((i) => `[slot ${i.slot}] ${i.name} x${i.count}`).join('\n');
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'equip_item',
    'Equip an item from inventory to a destination slot',
    {
      name: z.string(),
      item_name: z.string(),
      destination: z.enum(['hand', 'off-hand', 'head', 'torso', 'legs', 'feet']),
    },
    async ({ name, item_name, destination }) => {
      try {
        await manager.equipItem(name, item_name, destination);
        return { content: [{ type: 'text', text: `Equipped ${item_name} to ${destination}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'toss_item',
    'Drop an item from inventory',
    {
      name: z.string(),
      item_name: z.string(),
      count: z.number().optional().describe('Amount to drop (omit to drop entire stack)'),
    },
    async ({ name, item_name, count }) => {
      try {
        await manager.tossItem(name, item_name, count);
        return { content: [{ type: 'text', text: `Dropped ${count ?? 'all'} ${item_name}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_hotbar_slot',
    'Select a hotbar slot (0–8)',
    { name: z.string(), slot: z.number().min(0).max(8) },
    async ({ name, slot }) => {
      try {
        manager.setHotbarSlot(name, slot);
        return { content: [{ type: 'text', text: `Hotbar slot set to ${slot}.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
  );
}
