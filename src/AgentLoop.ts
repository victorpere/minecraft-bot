import Anthropic from '@anthropic-ai/sdk';
import type { BotManager } from './BotManager.js';

const client = new Anthropic();

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'send_chat',
    description: 'Send a message in Minecraft chat. Keep under 200 chars. Use sparingly — only one message per response unless absolutely necessary.',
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
    description: 'Get current health, food, position, and time of day.',
    input_schema: { type: 'object', properties: {} },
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
    description: 'Find nearby blocks of a given type.',
    input_schema: {
      type: 'object',
      properties: {
        block_name: { type: 'string', description: 'Block name e.g. "diamond_ore", "oak_log"' },
        max_distance: { type: 'number', description: 'Search radius in blocks (default 32)' },
        count: { type: 'number', description: 'Max results (default 5)' },
      },
      required: ['block_name'],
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
      case 'goto_position': {
        manager.gotoPosition(botName, input.x as number, input.y as number, input.z as number)
          .catch(() => {});
        return `Navigation started toward ${input.x} ${input.y} ${input.z}.`;
      }
      case 'goto_entity': {
        const err = await manager.gotoNearEntity(botName, input.entity_name as string, (input.range as number) ?? 2)
          .then(() => null)
          .catch((e: Error) => e.message);
        if (err) return `Navigation failed: ${err}`;
        return `Navigation started toward "${input.entity_name}".`;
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
        const results = manager.findBlocks(botName, input.block_name as string, (input.max_distance as number) ?? 32, (input.count as number) ?? 5);
        if (results.length === 0) return `No ${input.block_name} found.`;
        return results.map((p) => `(${p.x}, ${p.y}, ${p.z})`).join(', ');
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
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

export async function runAgentLoop(
  botName: string,
  speaker: string,
  message: string,
  manager: BotManager,
): Promise<void> {
  const status = manager.getStatus(botName);

  const systemPrompt = `You are a Minecraft bot. Your Minecraft username is shown in the game as a separate name — the player speaking to you is "${speaker}" (use this exact username when navigating to them with goto_entity).

Your current status:
- Position: ${JSON.stringify(status.position)}
- Health: ${status.health}/20, Food: ${status.food}/20
- Time: ${status.isDay ? 'Day' : 'Night'} (${status.timeOfDay})

Rules:
- Send AT MOST one chat message per request. Keep it under 200 chars.
- Do NOT send a chat message AND use a navigation tool — just navigate.
- When asked to come/follow/navigate, immediately call goto_entity with the speaker's exact username: "${speaker}".
- If goto_entity returns an error, tell the player what went wrong.
- Never say you're going to do something without actually calling the tool to do it.`;

  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: `${speaker} says: "${message}"` },
  ];

  let chatMessagesSent = 0;

  for (let i = 0; i < 10; i++) {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 512,
      system: systemPrompt,
      tools: TOOLS,
      messages,
    });

    // Send any text blocks as chat (with rate limiting)
    const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
    for (const block of textBlocks) {
      const text = block.text.trim();
      if (!text) continue;
      // Truncate to 200 chars rather than splitting (splitting caused chat desyncs)
      const truncated = text.length > 200 ? text.slice(0, 197) + '...' : text;
      if (chatMessagesSent > 0) await sleep(1000); // rate limit between messages
      manager.chat(botName, truncated);
      chatMessagesSent++;
    }

    if (response.stop_reason === 'end_turn') break;

    const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (toolUseBlocks.length === 0) break;

    messages.push({ role: 'assistant', content: response.content });

    // Execute tools sequentially to respect chat rate limits
    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of toolUseBlocks) {
      if (block.name === 'send_chat' && chatMessagesSent > 0) await sleep(1000);
      const result = await executeTool(block.name, block.input as ToolInput, botName, manager);
      if (block.name === 'send_chat') chatMessagesSent++;
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: result });
    }

    messages.push({ role: 'user', content: toolResults });
  }
}
