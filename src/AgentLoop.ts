import Anthropic from '@anthropic-ai/sdk';
import type { BotManager } from './BotManager.js';

const client = new Anthropic();

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'send_chat',
    description: 'Send a message in Minecraft chat. Keep messages under 200 chars.',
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
    description: 'Navigate to specific coordinates. Returns immediately, pathfinding runs in background.',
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
    description: 'Navigate near a player or entity by name. Returns immediately.',
    input_schema: {
      type: 'object',
      properties: {
        entity_name: { type: 'string', description: 'Player username or entity type' },
        range: { type: 'number', description: 'How close to get in blocks (default 2)' },
      },
      required: ['entity_name'],
    },
  },
  {
    name: 'stop_navigation',
    description: 'Stop current pathfinding.',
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
        manager.gotoPosition(botName, input.x as number, input.y as number, input.z as number).catch(() => {});
        return `Navigating to ${input.x} ${input.y} ${input.z}.`;
      }
      case 'goto_entity': {
        manager.gotoNearEntity(botName, input.entity_name as string, (input.range as number) ?? 2).catch(() => {});
        return `Navigating toward ${input.entity_name}.`;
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

  const systemPrompt = `You are ${botName}, a Minecraft bot. You are being spoken to by player "${speaker}" in the game.

Your current status:
- Position: ${JSON.stringify(status.position)}
- Health: ${status.health}/20, Food: ${status.food}/20
- Time: ${status.isDay ? 'Day' : 'Night'} (${status.timeOfDay})

Guidelines:
- Be helpful, friendly, and concise.
- Minecraft chat has a 256-character limit — keep messages short.
- If you need to say something long, use multiple send_chat calls.
- When navigating, tell the player you're on your way before calling goto_*.
- You can take multiple actions in sequence to fulfill a request.`;

  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: `${speaker} says: "${message}"` },
  ];

  // Agentic loop — keep going until Claude stops using tools
  for (let i = 0; i < 10; i++) {
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      system: systemPrompt,
      tools: TOOLS,
      messages,
    });

    // Collect any text blocks to send to chat
    const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
    for (const block of textBlocks) {
      if (block.text.trim()) {
        // Split long messages at 200 chars on word boundaries
        const words = block.text.trim().split(' ');
        let line = '';
        for (const word of words) {
          if ((line + ' ' + word).length > 200) {
            manager.chat(botName, line.trim());
            line = word;
          } else {
            line = line ? line + ' ' + word : word;
          }
        }
        if (line.trim()) manager.chat(botName, line.trim());
      }
    }

    if (response.stop_reason === 'end_turn') break;

    // Execute tool calls and feed results back
    const toolUseBlocks = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (toolUseBlocks.length === 0) break;

    messages.push({ role: 'assistant', content: response.content });

    const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
      toolUseBlocks.map(async (block) => ({
        type: 'tool_result' as const,
        tool_use_id: block.id,
        content: await executeTool(block.name, block.input as ToolInput, botName, manager),
      }))
    );

    messages.push({ role: 'user', content: toolResults });
  }
}
