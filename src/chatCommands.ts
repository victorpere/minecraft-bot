import { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
const { goals } = pathfinderPkg;
import { BotEntry, BotManager } from './BotManager.js';
import { runAgentLoop } from './AgentLoop.js';

type PushEvent = (type: string, data: Record<string, unknown>) => void;

interface Command {
  description: string;
  usage: string;
  handler: (bot: Bot, args: string[], pushEvent: PushEvent) => Promise<void> | void;
}

function buildCommands(entry: BotEntry): Record<string, Command> {
  return {
    help: {
      description: 'List available commands',
      usage: '!help',
      handler: (bot) => {
        const lines = Object.entries(buildCommands(entry)).map(([k, v]) => `${k}: ${v.description}`);
        bot.chat('WilburMCP commands: ' + lines.join(' | '));
      },
    },
    come: {
      description: 'Navigate to the nearest player or a named player',
      usage: '!come [player]',
      handler: async (bot, args, pushEvent) => {
        let target = args[0]
          ? Object.values(bot.players).find((p) => p.username.toLowerCase() === args[0].toLowerCase())
          : Object.values(bot.players).find((p) => p.username !== bot.username);

        if (!target?.entity) {
          bot.chat("I can't see that player right now.");
          return;
        }
        const pos = target.entity.position;
        pushEvent('command', { command: 'come', target: target.username });
        bot.chat(`Coming to ${target.username}!`);
        const goal = new goals.GoalNear(pos.x, pos.y, pos.z, 2);
        await bot.pathfinder.goto(goal);
        bot.chat(`I'm here, ${target.username}!`);
      },
    },
    goto: {
      description: 'Navigate to coordinates',
      usage: '!goto <x> <y> <z>',
      handler: async (bot, args, pushEvent) => {
        const [x, y, z] = args.map(Number);
        if ([x, y, z].some(isNaN)) {
          bot.chat('Usage: !goto <x> <y> <z>');
          return;
        }
        pushEvent('command', { command: 'goto', x, y, z });
        bot.chat(`Heading to ${x} ${y} ${z}!`);
        await bot.pathfinder.goto(new goals.GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z)));
        bot.chat(`Arrived at ${x} ${y} ${z}!`);
      },
    },
    stop: {
      description: 'Stop current navigation',
      usage: '!stop',
      handler: (bot, _args, pushEvent) => {
        bot.pathfinder.stop();
        bot.clearControlStates();
        pushEvent('command', { command: 'stop' });
        bot.chat('Stopped!');
      },
    },
    pos: {
      description: 'Report current position',
      usage: '!pos',
      handler: (bot) => {
        const p = bot.entity.position;
        bot.chat(`I'm at ${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)}`);
      },
    },
    health: {
      description: 'Report health and hunger',
      usage: '!health',
      handler: (bot) => {
        bot.chat(`Health: ${bot.health}/20  Food: ${bot.food}/20`);
      },
    },
    inventory: {
      description: 'List inventory contents',
      usage: '!inventory',
      handler: (bot) => {
        const items = bot.inventory.items();
        if (items.length === 0) {
          bot.chat('My inventory is empty.');
          return;
        }
        const summary = items.map((i) => `${i.name}x${i.count}`).join(', ');
        bot.chat(`Inventory: ${summary}`);
      },
    },
    dig: {
      description: 'Dig the block you are looking at',
      usage: '!dig',
      handler: async (bot, _args, pushEvent) => {
        const block = bot.blockAtCursor(5);
        if (!block) {
          bot.chat("I don't see a block to dig.");
          return;
        }
        if (!bot.canDigBlock(block)) {
          bot.chat(`I can't dig ${block.name} with my current tool.`);
          return;
        }
        pushEvent('command', { command: 'dig', block: block.name, position: block.position });
        bot.chat(`Digging ${block.name}...`);
        await bot.dig(block);
        bot.chat('Done!');
      },
    },
    say: {
      description: 'Make the bot say something',
      usage: '!say <message>',
      handler: (bot, args, pushEvent) => {
        const message = args.join(' ');
        if (!message) { bot.chat('Usage: !say <message>'); return; }
        pushEvent('command', { command: 'say', message });
        bot.chat(message);
      },
    },
  };
}

export function registerChatCommands(
  bot: Bot,
  entry: BotEntry,
  prefix: string,
  pushEvent: PushEvent,
  manager?: BotManager,
  nickname?: string,
): void {
  const commands = buildCommands(entry);

  // Names to respond to: the in-game username plus optional nickname, both case-insensitive
  const triggerNames = [bot.username.toLowerCase()];
  if (nickname) triggerNames.push(nickname.toLowerCase());

  // Deduplicate: 1.19+ sends chat in two packets, causing the event to fire twice
  const recentMessages = new Map<string, number>();
  const DEDUP_MS = 500;
  let agentBusy = false;

  bot.on('chat', (username, message) => {
    if (username === bot.username) return;
    const key = `${username}:${message}`;
    const now = Date.now();
    if (recentMessages.has(key) && now - recentMessages.get(key)! < DEDUP_MS) return;
    recentMessages.set(key, now);
    // Prune old entries so the map doesn't grow unboundedly
    for (const [k, t] of recentMessages) if (now - t > DEDUP_MS * 10) recentMessages.delete(k);

    // Agent mode: message contains bot's username or nickname, surrounded by word boundaries
    const msgLower = message.toLowerCase();
    const matchedName = triggerNames.find((name) => {
      const idx = msgLower.indexOf(name);
      if (idx === -1) return false;
      const before = idx === 0 || /\W/.test(msgLower[idx - 1]);
      const after = idx + name.length === msgLower.length || /\W/.test(msgLower[idx + name.length]);
      return before && after;
    });

    if (matchedName) {
      if (!manager) return;
      if (!process.env.ANTHROPIC_API_KEY) {
        bot.chat('(ANTHROPIC_API_KEY not set — agent mode disabled)');
        return;
      }
      // Strip the matched name (and surrounding punctuation/spaces) to get the actual request
      const userMessage = message.replace(new RegExp(`[,!?\\s]*${matchedName}[,!?\\s]*`, 'i'), ' ').trim();
      const isStopCommand = /^stop[!?.]*$/i.test(userMessage);
      if (agentBusy) {
        if (isStopCommand && manager) {
          manager.requestStop(entry.name);
          bot.chat('Stopping!');
        } else {
          bot.chat("One sec, still working on your last request!");
        }
        return;
      }
      if (isStopCommand) return; // nothing to stop
      if (!userMessage) return;
      pushEvent('agent_request', { username, message: userMessage });
      agentBusy = true;
      runAgentLoop(entry.name, username, userMessage, manager).catch((err: Error) => {
        bot.chat(`Sorry, something went wrong: ${err.message}`);
        pushEvent('agent_error', { error: err.message });
      }).finally(() => { agentBusy = false; });
      return;
    }

    // Command mode: message starts with prefix (e.g. "!come")
    if (!message.startsWith(prefix)) return;

    const [rawCmd, ...args] = message.slice(prefix.length).trim().split(/\s+/);
    const cmdName = rawCmd.toLowerCase();
    const cmd = commands[cmdName];

    if (!cmd) {
      bot.chat(`Unknown command "${cmdName}". Try ${prefix}help`);
      return;
    }

    pushEvent('chat_command', { username, command: cmdName, args });

    Promise.resolve(cmd.handler(bot, args, pushEvent)).catch((err: Error) => {
      bot.chat(`Error: ${err.message}`);
      pushEvent('command_error', { command: cmdName, error: err.message });
    });
  });
}
