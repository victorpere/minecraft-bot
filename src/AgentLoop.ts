import Anthropic from '@anthropic-ai/sdk';
import type { BotManager } from './BotManager.js';
import { appendFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const debugLog = join(homedir(), 'wilbur-mcp-debug.log');
function log(msg: string) { appendFileSync(debugLog, `[AgentLoop] ${msg}\n`); }

const client = new Anthropic();

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'send_chat',
    description: 'Send a message in Minecraft chat. Messages over 240 chars are auto-split. Use sparingly — only one message per response unless absolutely necessary.',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
      required: ['message'],
    },
  },
  {
    name: 'get_status',
    description: 'Get current health, food, position, held item, and time of day.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_inventory',
    description: 'List all items currently in the bot\'s inventory.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'consume_item',
    description: 'Eat or drink the item currently held in the bot\'s hand.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'set_hotbar_slot',
    description: 'Select which hotbar slot (0–8) is held in hand.',
    input_schema: {
      type: 'object',
      properties: {
        slot: { type: 'number', description: 'Hotbar slot index 0–8' },
      },
      required: ['slot'],
    },
  },
  {
    name: 'equip_item',
    description: 'Move an item from inventory into the bot\'s hand (or armor slot). Use destination "hand" to hold it.',
    input_schema: {
      type: 'object',
      properties: {
        item_name: { type: 'string', description: 'Item name e.g. "carrot", "diamond_sword"' },
        destination: { type: 'string', description: '"hand", "off-hand", "head", "torso", "legs", or "feet"' },
      },
      required: ['item_name', 'destination'],
    },
  },
  {
    name: 'place_block',
    description: 'Place a new block on a face of an EXISTING solid block at (x,y,z). The coordinates must point to an already-existing solid block — NOT the position where the new block will appear. The target position may contain air, water, or grass (the new block replaces them). Example: to add a block to the east side of a column at (334,65,-485), call place_block(334,65,-485,"east"). Provide item_name to auto-equip from inventory.',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        face: { type: 'string', description: '"top", "bottom", "north", "south", "east", or "west"' },
      },
      required: ['x', 'y', 'z', 'face'],
    },
  },
  {
    name: 'goto_position',
    description: 'Navigate to specific coordinates. Pathfinding runs in background — bot starts moving immediately.',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
    },
  },
  {
    name: 'goto_entity',
    description: 'Navigate near a player or entity by name. Use the exact Minecraft username. Pathfinding runs in background.',
    input_schema: {
      type: 'object',
      properties: {
        entity_name: { type: 'string', description: 'Exact Minecraft username or entity type (e.g. "villager")' },
        range: { type: 'number', description: 'How close to get in blocks (default 2)' },
      },
      required: ['entity_name'],
    },
  },
  {
    name: 'follow_entity',
    description: 'Continuously follow a player or entity, updating the path as they move. Use this when asked to "follow", "stay with", or "keep up with" someone. Call stop_navigation to stop.',
    input_schema: {
      type: 'object',
      properties: {
        entity_name: { type: 'string', description: 'Exact Minecraft username or entity type' },
        range: { type: 'number', description: 'How close to stay in blocks (default 3)' },
      },
      required: ['entity_name'],
    },
  },
  {
    name: 'stop_navigation',
    description: 'Stop current pathfinding or following.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'find_blocks',
    description: 'Find nearby blocks of a given type. Returns exact coordinates. When asked to break or collect ALL blocks of a type, pass a high count (e.g. 50) so none are missed.',
    input_schema: {
      type: 'object',
      properties: {
        block_name: { type: 'string', description: 'Block name e.g. "diamond_ore", "oak_log"' },
        max_distance: { type: 'number', description: 'Search radius in blocks (default 32)' },
        count: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['block_name'],
    },
  },
  {
    name: 'collect_drops',
    description: 'Walk to and pick up item stacks lying on the ground nearby (e.g. drops from broken blocks). The bot visits each drop until all reachable ones are collected.',
    input_schema: {
      type: 'object',
      properties: {
        max_distance: { type: 'number', description: 'Search radius in blocks (default 16)' },
      },
    },
  },
  {
    name: 'get_nearby_entities',
    description: 'List players and entities near the bot.',
    input_schema: {
      type: 'object',
      properties: {
        max_distance: { type: 'number', description: 'Search radius in blocks (default 16)' },
      },
    },
  },
  {
    name: 'look_at',
    description: 'Make the bot look at specific coordinates.',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
    },
  },
  {
    name: 'open_container',
    description: 'Open a chest, barrel, or shulker box at the given coordinates. The bot navigates to it automatically.',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
    },
  },
  {
    name: 'list_container',
    description: 'List the items inside the currently open container.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'withdraw_item',
    description: 'Take items from the open container and put them in the bot\'s inventory.',
    input_schema: {
      type: 'object',
      properties: {
        item_name: { type: 'string', description: 'Item name e.g. "oak_log", "diamond"' },
        count: { type: 'number', description: 'How many to take' },
      },
      required: ['item_name', 'count'],
    },
  },
  {
    name: 'deposit_item',
    description: 'Put items from the bot\'s inventory into the open container.',
    input_schema: {
      type: 'object',
      properties: {
        item_name: { type: 'string', description: 'Item name e.g. "oak_log", "diamond"' },
        count: { type: 'number', description: 'How many to deposit' },
      },
      required: ['item_name', 'count'],
    },
  },
  {
    name: 'close_container',
    description: 'Close the currently open container.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_block_at',
    description: 'Returns the block type at exact coordinates. Use this to check what block exists at a specific position.',
    input_schema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
    },
  },
  {
    name: 'scan_region',
    description: 'Scan a 3D box between two corners (max 20000 blocks) and return all non-air blocks. Bulk block types (water, stone, …) are summarized as a count with bounding box; sparse blocks are listed individually with exact coordinates. Use to survey existing blocks before building against them.',
    input_schema: {
      type: 'object',
      properties: {
        x1: { type: 'number' }, y1: { type: 'number' }, z1: { type: 'number' },
        x2: { type: 'number' }, y2: { type: 'number' }, z2: { type: 'number' },
      },
      required: ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'],
    },
    cache_control: { type: 'ephemeral' },
  } as Anthropic.Tool,
];

type ToolInput = Record<string, unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function executeTool(name: string, input: ToolInput, botName: string, manager: BotManager): Promise<string> {
  try {
    switch (name) {
      case 'send_chat': {
        manager.chat(botName, input.message as string);
        return 'Message sent.';
      }
      case 'get_status': {
        return JSON.stringify(manager.getStatus(botName), null, 2);
      }
      case 'list_inventory': {
        const items = manager.listInventory(botName);
        if (items.length === 0) return 'Inventory is empty.';
        return items.map((i) => `${i.name} x${i.count}${i.slot !== undefined ? ` (slot ${i.slot})` : ''}`).join(', ');
      }
      case 'consume_item': {
        await manager.consumeHeldItem(botName);
        return 'Consumed held item.';
      }
      case 'set_hotbar_slot': {
        manager.setHotbarSlot(botName, input.slot as number);
        return `Now holding hotbar slot ${input.slot}.`;
      }
      case 'equip_item': {
        await manager.equipItem(botName, input.item_name as string, input.destination as 'hand' | 'off-hand' | 'head' | 'torso' | 'legs' | 'feet');
        return `Equipped ${input.item_name} to ${input.destination}.`;
      }
      case 'place_block': {
        await manager.placeBlock(botName, input.x as number, input.y as number, input.z as number, input.face as 'top' | 'bottom' | 'north' | 'south' | 'east' | 'west');
        return `Block placed on ${input.face} face of (${input.x}, ${input.y}, ${input.z}).`;
      }
      case 'goto_position': {
        manager.gotoPosition(botName, input.x as number, input.y as number, input.z as number)
          .catch(() => {});
        return `Navigation started toward ${input.x} ${input.y} ${input.z}.`;
      }
      case 'goto_entity': {
        // Check entity exists before starting (synchronous), but don't await navigation
        try {
          manager.gotoNearEntity(botName, input.entity_name as string, (input.range as number) ?? 2).catch(() => {});
          return `Navigation started toward "${input.entity_name}".`;
        } catch (e) {
          return `Cannot navigate: ${(e as Error).message}`;
        }
      }
      case 'follow_entity': {
        try {
          manager.followEntity(botName, input.entity_name as string, (input.range as number) ?? 3);
          return `Now following "${input.entity_name}".`;
        } catch (e) {
          return `Follow failed: ${(e as Error).message}`;
        }
      }
      case 'stop_navigation': {
        manager.stopNavigation(botName);
        return 'Navigation stopped.';
      }
      case 'find_blocks': {
        const results = manager.findBlocks(botName, input.block_name as string, (input.max_distance as number) ?? 32, (input.count as number) ?? 20);
        if (results.length === 0) return `No ${input.block_name} found.`;
        return results.map((p) => `(${p.x}, ${p.y}, ${p.z})`).join(', ');
      }
      case 'collect_drops': {
        return await manager.collectDrops(botName, (input.max_distance as number) ?? 16);
      }
      case 'get_nearby_entities': {
        const entities = manager.getNearbyEntities(botName, (input.max_distance as number) ?? 16);
        if (entities.length === 0) return 'No entities nearby.';
        return entities.map((e) => `${e.name} (${e.type}) ${e.distance}m away`).join(', ');
      }
      case 'look_at': {
        manager.lookAt(botName, input.x as number, input.y as number, input.z as number);
        return `Now looking at ${input.x} ${input.y} ${input.z}.`;
      }
      case 'open_container': {
        return await manager.openContainer(botName, input.x as number, input.y as number, input.z as number);
      }
      case 'list_container': {
        const items = manager.listContainer(botName);
        if (items.length === 0) return 'Container is empty.';
        return items.map((i) => `${i.name} x${i.count} (slot ${i.slot})`).join(', ');
      }
      case 'withdraw_item': {
        await manager.withdrawFromContainer(botName, input.item_name as string, input.count as number);
        return `Withdrew ${input.count}x ${input.item_name} from container.`;
      }
      case 'deposit_item': {
        await manager.depositToContainer(botName, input.item_name as string, input.count as number);
        return `Deposited ${input.count}x ${input.item_name} into container.`;
      }
      case 'close_container': {
        manager.closeContainer(botName);
        return 'Container closed.';
      }
      case 'get_block_at': {
        const block = manager.getBlockAt(botName, input.x as number, input.y as number, input.z as number);
        if (!block) return `No block at (${input.x}, ${input.y}, ${input.z}).`;
        return `${block.name} at (${input.x}, ${input.y}, ${input.z}).`;
      }
      case 'scan_region': {
        const blocks = manager.scanRegion(botName, input.x1 as number, input.y1 as number, input.z1 as number, input.x2 as number, input.y2 as number, input.z2 as number);
        if (blocks.length === 0) return `No non-air blocks found in region (${input.x1},${input.y1},${input.z1}) to (${input.x2},${input.y2},${input.z2}).`;
        // Aggregate bulk block types (water, stone seabeds, …) so they don't drown out the
        // individually listed blocks the model needs as placement references.
        const byName = new Map<string, { x: number; y: number; z: number }[]>();
        for (const b of blocks) {
          const list = byName.get(b.name) ?? [];
          list.push(b);
          byName.set(b.name, list);
        }
        const parts: string[] = [];
        for (const [blockName, list] of byName) {
          if (list.length <= 8) {
            parts.push(...list.map(p => `${blockName} at (${p.x},${p.y},${p.z})`));
          } else {
            const xs = list.map(p => p.x), ys = list.map(p => p.y), zs = list.map(p => p.z);
            parts.push(`${blockName} x${list.length} filling (${Math.min(...xs)},${Math.min(...ys)},${Math.min(...zs)}) to (${Math.max(...xs)},${Math.max(...ys)},${Math.max(...zs)})`);
          }
        }
        return parts.join(', ');
      }
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

const MAX_HISTORY = 40;

export async function runAgentLoop(
  botName: string,
  speaker: string,
  message: string,
  manager: BotManager,
): Promise<void> {
  const status = manager.getStatus(botName);
  const inventory = manager.listInventory(botName);
  const inventorySummary = inventory.length > 0
    ? inventory.map((i) => `${i.name} x${i.count}`).join(', ')
    : 'empty (or not yet synced)';

  const systemPrompt = `You are a Minecraft bot. Your Minecraft username is shown in the game as a separate name — the player speaking to you is "${speaker}" (use this exact username when navigating to them with goto_entity).

Rules:
- You may send AT MOST ONE chat message for the entire request. Zero is fine.
- When asked to move/come/follow/navigate: call the tool ONLY, no chat message.
- When asked a question: call any needed info tools first, then ALWAYS call send_chat to answer.
- Use "${speaker}" as the exact entity_name when navigating to the speaker.
- Do not explain failures or retry in chat — just call the tool and stop.
- look_at only rotates the bot's head — it provides NO information about what block is there. To check whether a block exists or what type it is, use find_blocks (by type), get_block_at (by exact coordinates), or scan_region (to find any non-air block across a Y range). Never claim to see or not see a block based on look_at alone.
- When asked to break blocks of a type: ALWAYS call find_blocks in THIS request to get fresh coordinates — never reuse coordinates from earlier scans or previous messages, and never guess. If asked to break "them" or "all", pass a high count (e.g. 50) to find_blocks. scan_region results from earlier turns are NOT a complete list of matching blocks.
- After breaking the blocks found: call find_blocks for the same type again to verify. If any remain, break those too, and repeat until find_blocks returns none. Then call collect_drops to pick up the dropped items. Only then report the result in chat — state the actual number broken.
- Announcing an action does NOT complete it. If you say you are about to do something, you MUST carry it out in this SAME request with tool calls before ending your turn. Never end your turn while work you promised is still pending — a request is only complete when the physical work is done.
- When asked to build something: decide the exact coordinates yourself (use scan_region and get_nearby_entities to survey the area), then place every block with place_block, one by one, in this same request. Do not stop after describing your plan or asking where — if the player leaves the location or design up to you, just pick something sensible and build it.
- When asked about blocks above or below a position without knowing the exact Y, use scan_region to sweep the full relevant Y range (e.g. player's Y to Y+50 for "above me").
- When placing blocks: place_block(x,y,z,face) places a new block on the FACE of the existing solid block at (x,y,z). The (x,y,z) must be an EXISTING solid block, not an air position. To place a block to the east of column block (334,65,-485), call place_block(334,65,-485,"east") — not place_block(335,65,-485,"west"). Always verify the reference block exists before placing against it.
- place_block CAN place into water, grass, and other replaceable blocks — the new block replaces them. Building a dock over water means placing planks exactly where the water is.
- NEVER call goto_position targeting water — you cannot swim reliably and will get stuck. To build over water, stand on the shore or on blocks you already placed (placement reach is about 4.5 blocks), place the next block against an existing one, then walk onto your own new blocks to extend further out.
- Before announcing a build is complete: verify with scan_region over the build area that the blocks are actually there. If placements failed, fix them first. In chat, describe what you ACTUALLY built — never claim success for blocks that returned errors.`;

  const freshUserTurn = `[Status — SPEAKER is "${speaker}"]
Position: ${JSON.stringify(status.position)}
Health: ${status.health}/20, Food: ${status.food}/20
Held item: ${status.heldItem ? `${status.heldItem.name} x${status.heldItem.count} (hotbar slot ${status.hotbarSlot})` : 'empty'}
Inventory: ${inventorySummary}
Time: ${status.isDay ? 'Day' : 'Night'} (${status.timeOfDay})

${speaker} says: "${message}"`;

  const entry = manager.get(botName);
  const messages: Anthropic.MessageParam[] = [
    ...entry.conversationHistory,
    { role: 'user', content: freshUserTurn },
  ];

  let chatMessagesSent = 0;

  log(`Starting loop for "${botName}" — "${speaker}" says: "${message}"`);
  log(`Inventory: ${inventorySummary}`);

  // If history is corrupted (orphaned tool_result/tool_use), clear it and retry once.
  async function createWithHistoryRecovery(msgs: Anthropic.MessageParam[], attempt = 0): Promise<Anthropic.Message> {
    try {
      return await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 8192,
        system: systemPrompt,
        tools: TOOLS,
        messages: msgs,
      });
    } catch (e: unknown) {
      const msg = (e as Error).message ?? '';
      if (attempt === 0 && msg.includes('tool_use_id') && entry.conversationHistory.length > 0) {
        log(`History corruption detected — clearing conversation history and retrying`);
        entry.conversationHistory = [];
        // Rebuild messages with fresh history
        const freshMsgs: Anthropic.MessageParam[] = [{ role: 'user', content: freshUserTurn }];
        messages.length = 0;
        freshMsgs.forEach(m => messages.push(m));
        return createWithHistoryRecovery(freshMsgs, 1);
      }
      throw e;
    }
  }

  let consecutiveFailureTurns = 0;
  let abortedEarly = false;
  for (let i = 0; i < 20; i++) {
    const response = await createWithHistoryRecovery(messages);

    log(`Turn ${i}: stop_reason=${response.stop_reason} content=${JSON.stringify(response.content.map(b => b.type === 'tool_use' ? `tool:${b.name}(${JSON.stringify(b.input)})` : `text:${(b as Anthropic.TextBlock).text?.slice(0, 80)}`))}`)

    if (response.stop_reason === 'end_turn') {
      messages.push({ role: 'assistant', content: response.content });
      // Send the final text reply if the model answered in prose instead of via send_chat
      if (chatMessagesSent === 0) {
        const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text.trim()).filter(Boolean).join(' ');
        if (text) { manager.chat(botName, text); chatMessagesSent++; }
      }
      break;
    }

    const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (toolUseBlocks.length === 0) break;

    messages.push({ role: 'assistant', content: response.content });

    // Execute tools sequentially; block send_chat if we already sent a message this run
    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of toolUseBlocks) {
      let result: string;
      if (block.name === 'send_chat' && chatMessagesSent >= 1) {
        result = 'Message suppressed — already sent one message this turn to avoid chat desync.';
      } else if (Object.keys(block.input ?? {}).length === 0 && (((TOOLS.find(t => t.name === block.name)?.input_schema as { required?: string[] } | undefined)?.required?.length ?? 0) > 0)) {
        result = 'Tool call ignored — parameters were missing (likely from a truncated response).';
      } else {
        result = await executeTool(block.name, block.input as ToolInput, botName, manager);
        if (block.name === 'send_chat') chatMessagesSent++;
      }
      log(`Tool ${block.name} → ${result.slice(0, 120)}`);
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: result });
    }

    messages.push({ role: 'user', content: toolResults });

    const allFailed = toolResults.every(r => typeof r.content === 'string' && r.content.startsWith('Error:'));
    if (allFailed) {
      consecutiveFailureTurns++;
      if (consecutiveFailureTurns >= 3) {
        log(`Early exit: ${consecutiveFailureTurns} consecutive all-failure turns`);
        abortedEarly = true;
        break;
      }
    } else {
      consecutiveFailureTurns = 0;
    }
  }
  if (chatMessagesSent === 0 || abortedEarly) {
    // Loop ended without a reply, or aborted on repeated errors — tell the player instead of going silent.
    try {
      const clarifyMessages: Anthropic.MessageParam[] = [
        ...messages,
        { role: 'user', content: 'The task loop has ended (out of turns or repeated tool errors). In one short sentence, tell the player what you tried, what went wrong, and what you need from them to continue.' },
      ];
      const clarify = await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 128,
        system: systemPrompt,
        messages: clarifyMessages,
      });
      const clarifyText = clarify.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text.trim()).filter(Boolean).join(' ');
      if (clarifyText) manager.chat(botName, clarifyText);
    } catch { /* ignore — bot stays silent rather than crashing */ }
  }

  // Persist completed exchanges; trim to keep the last MAX_HISTORY messages.
  // Always start on a user turn after trimming.
  let newHistory = messages;
  if (newHistory.length > MAX_HISTORY) {
    newHistory = newHistory.slice(-MAX_HISTORY);
    // Advance past any leading messages that would leave orphaned tool_result blocks:
    // - assistant messages (tool_use blocks with no matching tool_result)
    // - user messages that are purely tool_result arrays (their tool_use was sliced off)
    while (newHistory.length > 0) {
      const first = newHistory[0];
      if (first.role === 'assistant') { newHistory = newHistory.slice(1); continue; }
      if (first.role === 'user' && Array.isArray(first.content) && first.content.every((b) => (b as { type: string }).type === 'tool_result')) {
        newHistory = newHistory.slice(1); continue;
      }
      break;
    }
  }
  entry.conversationHistory = newHistory;

  log(`Loop done, chatMessagesSent=${chatMessagesSent}, historyLength=${entry.conversationHistory.length}`);
}
