import mineflayer, { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
const { pathfinder, Movements, goals } = pathfinderPkg;
import { Vec3 } from 'vec3';
import open from 'open';
import { appendFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { registerChatCommands } from './chatCommands.js';
import { accountManager } from './AccountManager.js';

const chatLogFile = join(homedir(), 'wilbur-mcp-chat.log');

function log(msg: string) {
  const line = `[${new Date().toISOString()}] [BotManager] ${msg}\n`;
  process.stderr.write(line);
  appendFileSync(join(homedir(), 'wilbur-mcp-debug.log'), line);
}

export interface BotEvent {
  timestamp: string;
  type: string;
  data: Record<string, unknown>;
}

export interface BotEntry {
  bot: Bot;
  name: string;
  host: string;
  port: number;
  events: BotEvent[];
  connected: boolean;
  currentGoal?: { goal: InstanceType<typeof goals.Goal>; dynamic: boolean; followEntity?: object; followBaseRange?: number };
  stuckWatcher?: ReturnType<typeof setInterval>;
  openWindow?: import('mineflayer').Chest;
  // Persistent conversation history for multi-turn tasks (completed exchanges only)
  conversationHistory: import('@anthropic-ai/sdk').Anthropic.MessageParam[];
}

const MAX_EVENTS = 200;

// Blocks the game replaces when a block is placed into them — placement into these
// is valid (e.g. planks into water when building a dock), and they can't be placed against.
const REPLACEABLE_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'water', 'lava',
  'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'snow', 'vine', 'light',
]);

export class BotManager {
  private bots = new Map<string, BotEntry>();

  private pushEvent(entry: BotEntry, type: string, data: Record<string, unknown>) {
    entry.events.push({ timestamp: new Date().toISOString(), type, data });
    if (entry.events.length > MAX_EVENTS) entry.events.shift();
  }

  connect(params: {
    name: string;
    host: string;
    port: number;
    username: string;
    auth?: 'offline' | 'microsoft';
    version?: string;
    commandPrefix?: string;
    nickname?: string;
  }): BotEntry {
    if (this.bots.has(params.name)) {
      throw new Error(`Bot "${params.name}" already exists. Disconnect it first.`);
    }

    const bot = mineflayer.createBot({
      host: params.host,
      port: params.port,
      username: params.username,
      version: params.version,
      auth: params.auth ?? 'offline',
      profilesFolder: accountManager.authCacheDir(),
      onMsaCode: (data: { verification_uri: string; user_code: string }) => {
        const url = `${data.verification_uri}?otc=${data.user_code}`;
        open(url).catch(() => {});
      },
    });

    bot.loadPlugin(pathfinder);

    const entry: BotEntry = {
      bot,
      name: params.name,
      host: params.host,
      port: params.port,
      events: [],
      connected: false,
      conversationHistory: [],
    };

    this.bots.set(params.name, entry);

    bot.once('spawn', () => {
      entry.connected = true;

      // Patch bot.chat here — plugins are fully injected by spawn time
      const origChat = bot.chat.bind(bot);
      bot.chat = (message: string) => {
        const MAX = 240;
        const send = (chunk: string) => {
          appendFileSync(chatLogFile, `[${new Date().toLocaleTimeString()}] <${bot.username}> ${chunk}\n`);
          origChat(chunk);
        };
        if (message.length <= MAX) { send(message); return; }
        let remaining = message;
        while (remaining.length > 0) {
          if (remaining.length <= MAX) { send(remaining); break; }
          let split = remaining.lastIndexOf(' ', MAX);
          if (split <= 0) split = MAX;
          send(remaining.slice(0, split));
          remaining = remaining.slice(split).trimStart();
        }
      };

      const defaultMovements = new Movements(bot);
      defaultMovements.canDig = false;
      defaultMovements.allowSprinting = true;
      defaultMovements.allowParkour = true;
      defaultMovements.maxDropDown = 4;
      (defaultMovements as unknown as { maxNodes: number }).maxNodes = 8000;

      // Fix pathfinder diagonal corner-clipping bug: getMoveDiagonal uses min(cost1, cost2)
      // for the two adjacent corner blocks, so it allows a diagonal move even if one corner
      // is a solid wall (leaves, fences, etc.) as long as the other corner is open. The bot
      // then physically clips the solid corner. Fix: require BOTH corners to be passable by
      // summing their costs instead of taking the minimum.
      {
        type MovementsInternal = { getMoveDiagonal: (node: object, dir: object, neighbors: object[]) => void };
        const mv = defaultMovements as unknown as MovementsInternal;
        const orig = mv.getMoveDiagonal.bind(defaultMovements);
        mv.getMoveDiagonal = function patchedGetMoveDiagonal(node: object, dir: object, neighbors: object[]) {
          const before = neighbors.length;
          orig(node, dir, neighbors);
          // The original added 0 or 1 diagonal neighbor. We don't need to inspect internal
          // cost math — just re-run a block-safety check on both corner blocks ourselves
          // and remove any neighbor that cuts through a solid corner.
          if (neighbors.length === before) return; // nothing added, nothing to fix
          const d = dir as { x: number; z: number };
          const n = node as { x: number; y: number; z: number };
          const mv2 = defaultMovements as unknown as { getBlock: (pos: object, dx: number, dy: number, dz: number) => { safe: boolean; physical: boolean } };
          // Check the two corner blocks at player-head and player-feet for both sides.
          const cornerZ = mv2.getBlock(n, 0, 0, d.z);     // z-direction corner (feet)
          const cornerX = mv2.getBlock(n, d.x, 0, 0);     // x-direction corner (feet)
          const cornerZH = mv2.getBlock(n, 0, 1, d.z);    // z-direction corner (head)
          const cornerXH = mv2.getBlock(n, d.x, 1, 0);    // x-direction corner (head)
          const blocked = (!cornerZ.safe && cornerZ.physical) ||
                          (!cornerX.safe && cornerX.physical) ||
                          (!cornerZH.safe && cornerZH.physical) ||
                          (!cornerXH.safe && cornerXH.physical);
          if (blocked) neighbors.splice(before); // remove the diagonal neighbor
        };
      }

      bot.pathfinder.setMovements(defaultMovements);
      bot.pathfinder.thinkTimeout = 10000;

      // Step-up jump helper: forces forward+jump when next path node is 1 block higher;
      // backs up when pressed against the wall to get run-up clearance.
      let stepUpFirstNode: { x: number; y: number; z: number } | null = null;
      // Locked once the bot is confirmed stuck near a 1-block step-up node.
      let stepUpCliffNode: { x: number; y: number; z: number } | null = null;
      let stepUpBackingUp = false;
      let stepUpNearTicks = 0;   // consecutive ticks bot has been within 1.5 of node
      let stepUpAirborneTicks = 0; // ticks spent airborne in the active phase
      const clearStepUp = (_reason: string) => {
        stepUpFirstNode = null;
        stepUpCliffNode = null;
        stepUpBackingUp = false;
        stepUpNearTicks = 0;
        stepUpAirborneTicks = 0;
      };
      bot.on('path_update', (r: { status: string; path?: Array<{ x: number; y: number; z: number }> }) => {
        stepUpFirstNode = r.path?.[0] ?? null;
        // Don't reset cliffNode/backing — path_update fires while backing up and we
        // need to keep the cliff reference intact through the whole cycle.
        if (!stepUpCliffNode) stepUpNearTicks = 0;
      });
      bot.on('goal_reached', () => clearStepUp('goal_reached'));
      bot.on('path_reset', (reason: string) => {
        if (reason !== 'stuck') clearStepUp(`path_reset:${reason}`);
      });
      bot.on('physicsTick', () => {
        try {
          if (!stepUpFirstNode && !stepUpCliffNode) return;
          const pos = bot.entity.position;

          if (!stepUpCliffNode) {
            const node = stepUpFirstNode!;
            const dy = node.y - pos.y;
            if (dy <= 0.5 || dy >= 1.5) { stepUpNearTicks = 0; return; }

            const xzDist = Math.sqrt((node.x - pos.x) ** 2 + (node.z - pos.z) ** 2);
            if (xzDist < 1.5) {
              if (++stepUpNearTicks >= 10) {
                stepUpCliffNode = { x: node.x, y: node.y, z: node.z };
                stepUpBackingUp = true;
              }
            } else {
              stepUpNearTicks = 0;
            }
            return;
          }

          const cliff = stepUpCliffNode!;
          const xzDist = Math.sqrt((cliff.x - pos.x) ** 2 + (cliff.z - pos.z) ** 2);


          const client = (bot as unknown as { _client: { write: (n: string, d: unknown) => void } })._client;

          if (stepUpBackingUp) {
            if (xzDist > 2.0 && bot.entity.onGround) {
              stepUpBackingUp = false;
              stepUpAirborneTicks = 0;
            } else {
              bot.setControlState('forward', false);
              bot.setControlState('back', true);
              bot.setControlState('jump', false);
              // Don't send player_input backward — it causes the server to accept
              // mid-air backward drift, leaving the bot floating.
              return;
            }
          }

          // Escape hatch: if airborne for too long (server pinned bot mid-air),
          // reset so pathfinder can try a different approach.
          if (!bot.entity.onGround) {
            if (++stepUpAirborneTicks > 40) {
              clearStepUp('airborne_timeout');
              return;
            }
          } else {
            stepUpAirborneTicks = 0;
          }

          // Only disengage when actually landed on the upper level.
          if (pos.y >= cliff.y - 0.5 && bot.entity.onGround) { clearStepUp('reached_top'); return; }

          bot.setControlState('back', false);
          bot.setControlState('forward', true);
          // Only enable jump once close to the cliff. If jump is set from the
          // backup exit position (~2.5 blocks away), it fires immediately on the
          // first onGround=true tick and the bot lands far short of the platform.
          // Approaching first ensures jump fires at xzDist<1.5 where the
          // trajectory actually clears onto the platform.
          const nearCliff = xzDist < 1.5;
          bot.setControlState('jump', nearCliff);
          try {
            client.write('player_input', { inputs: { forward: true, jump: nearCliff } });
          } catch (_2) {}
        } catch (_) {}
      });


      this.startStuckWatcher(bot, entry);
      this.pushEvent(entry, 'spawn', { message: 'Bot spawned and ready' });
      registerChatCommands(bot, entry, params.commandPrefix ?? '!', (type, data) =>
        this.pushEvent(entry, type, data),
        this,
        params.nickname,
      );
      this.startAutoEat(bot, entry);
    });

    bot.on('chat', (username, message) => {
      if (username === bot.username) return; // outgoing already logged in bot.chat patch
      appendFileSync(chatLogFile, `[${new Date().toLocaleTimeString()}] <${username}> ${message}\n`);
      this.pushEvent(entry, 'chat', { username, message });
    });

    bot.on('health', () => {
      this.pushEvent(entry, 'health', {
        health: bot.health,
        food: bot.food,
        saturation: bot.foodSaturation,
      });
    });

    bot.on('death', () => {
      this.pushEvent(entry, 'death', { message: 'Bot died and respawned' });
    });

    bot.on('kicked', (reason) => {
      entry.connected = false;
      this.pushEvent(entry, 'kicked', { reason });
    });

    bot.on('error', (err) => {
      this.pushEvent(entry, 'error', { message: err.message });
    });

    bot.on('end', () => {
      entry.connected = false;
      if (entry.stuckWatcher) { clearInterval(entry.stuckWatcher); entry.stuckWatcher = undefined; }
      this.pushEvent(entry, 'disconnected', { message: 'Connection ended' });
    });

    return entry;
  }

  disconnect(name: string): void {
    const entry = this.get(name);
    entry.bot.quit('Disconnected via WilburMCP');
    this.bots.delete(name);
  }

  get(name: string): BotEntry {
    const entry = this.bots.get(name);
    if (!entry) throw new Error(`Bot "${name}" not found.`);
    return entry;
  }

  list(): Array<{ name: string; host: string; port: number; connected: boolean }> {
    return Array.from(this.bots.values()).map((e) => ({
      name: e.name,
      host: e.host,
      port: e.port,
      connected: e.connected,
    }));
  }

  getEvents(name: string, limit = 50): BotEvent[] {
    const entry = this.get(name);
    return entry.events.slice(-limit);
  }



  private startStuckWatcher(bot: Bot, entry: BotEntry) {
    // Clear currentGoal when pathfinder reaches it naturally
    bot.on('goal_reached', () => { entry.currentGoal = undefined; });

    let lastPos = bot.entity.position.clone();
    let stuckTicks = 0;

    entry.stuckWatcher = setInterval(async () => {
      if (!entry.currentGoal) return;
      const pos = bot.entity.position;
      const moved = pos.distanceTo(lastPos);
      lastPos = pos.clone();
      if (moved < 0.5) {
        stuckTicks++;
        const savedGoal = entry.currentGoal; // save before any awaits

        if (stuckTicks > 3) {
          // Genuinely trapped — give up and let the player know
          console.error(`[BotManager] Bot "${entry.name}" giving up navigation after ${stuckTicks} stuck ticks`);
          (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
          entry.currentGoal = undefined;
          stuckTicks = 0;
          bot.chat("I'm stuck and can't find a path to you — please come to me!");
          return;
        }

        console.error(`[BotManager] Bot "${entry.name}" stuck (tick ${stuckTicks}) — jumping to unstick`);
        (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
        const strafeControl = stuckTicks % 2 === 0 ? 'left' : 'right';
        bot.setControlState('jump', true);
        bot.setControlState(strafeControl, true);
        await new Promise(r => setTimeout(r, 800));
        bot.clearControlStates();
        await new Promise(r => setTimeout(r, 200));
        lastPos = bot.entity.position.clone();
        bot.pathfinder.setGoal(savedGoal.goal, savedGoal.dynamic);
      } else {
        stuckTicks = 0;
      }
    }, 5000);
  }

  private startAutoEat(bot: Bot, entry: BotEntry) {
    let eating = false;
    let lastAttempt = 0;
    bot.on('health', async () => {
      const gameMode = (bot as unknown as { game?: { gameMode?: string } }).game?.gameMode;
      if (bot.food >= 18 || gameMode === 'creative' || gameMode === 'spectator') return;
      // health fires on every damage tick — don't stack eat attempts or retry in a tight loop
      if (eating || Date.now() - lastAttempt < 10000) return;
      eating = true;
      lastAttempt = Date.now();
      const prevSlot = bot.quickBarSlot;
      try {
        const foods = (bot.registry as unknown as { foodsByName?: Record<string, unknown> }).foodsByName ?? {};
        const food = bot.inventory.items().find((i) => i.name in foods);
        if (!food) return;
        await bot.equip(food, 'hand');
        await bot.consume();
        console.error(`[BotManager] Bot "${entry.name}" ate ${food.name} (food: ${bot.food}/20)`);
      } catch { /* couldn't eat — retry after cooldown */ }
      finally {
        bot.setQuickBarSlot(prevSlot);
        eating = false;
      }
    });
  }

  // True when the bot's feet are in water (swimming or floating).
  private isInWater(bot: Bot): boolean {
    const feet = bot.blockAt(bot.entity.position.floored());
    return feet?.name === 'water';
  }

  // The pathfinder cannot produce movement while the bot is swimming, so every goto from
  // water instantly fails "Stuck". Escape with raw controls instead: face the nearest
  // climbable solid block and hold jump+forward together — the combination players use
  // to climb out of water. Tries the closest few candidates before giving up.
  private async escapeWater(entry: BotEntry): Promise<void> {
    const { bot } = entry;
    if (!this.isInWater(bot)) return;
    log(`Bot "${entry.name}" is in water — swimming to shore`);

    // Collect climbable solid blocks: top at feet level or one above (dy -1 or 0 relative
    // to the feet block). A block one level HIGHER (dy +1) would need a 2-block climb from
    // water, which is impossible — that's a wall, not an exit.
    const p = bot.entity.position;
    const origin = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const candidates: Vec3[] = [];
    for (let r = 1; r <= 16 && candidates.length < 12; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue; // ring perimeter only
          for (let dy = -1; dy <= 0; dy++) {
            const pos = origin.offset(dx, dy, dz);
            const block = bot.blockAt(pos);
            if (!block || REPLACEABLE_BLOCKS.has(block.name)) continue;
            const above1 = bot.blockAt(pos.offset(0, 1, 0));
            const above2 = bot.blockAt(pos.offset(0, 2, 0));
            if (above1 && above1.name !== 'air') continue;
            if (above2 && above2.name !== 'air') continue;
            candidates.push(pos);
          }
        }
      }
    }
    if (candidates.length === 0) {
      throw new Error('I am in deep water with no climbable shore within 16 blocks — place a block next to me at water level or lead me out.');
    }
    const botPos = new Vec3(p.x, p.y, p.z);
    candidates.sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos));

    // True once the bot is out of the water standing on something solid. Don't rely on
    // entity.onGround — it flickers while jump is held.
    const standingOnLand = () => {
      if (this.isInWater(bot)) return false;
      const feet = bot.entity.position;
      const below = bot.blockAt(new Vec3(Math.floor(feet.x), Math.floor(feet.y) - 1, Math.floor(feet.z)));
      return !!below && !REPLACEABLE_BLOCKS.has(below.name);
    };

    try {
      const overallDeadline = Date.now() + 30000;
      for (const target of candidates.slice(0, 8)) {
        if (Date.now() > overallDeadline) break;
        const standCenter = target.offset(0.5, 1.2, 0.5);
        const candidateDeadline = Date.now() + 8000;
        let lastDist = Infinity;
        let noProgressMs = 0;
        while (Date.now() < candidateDeadline) {
          await bot.lookAt(standCenter, true).catch(() => {});
          bot.setControlState('jump', true);
          bot.setControlState('forward', true);
          bot.setControlState('sprint', true);
          await new Promise(r => setTimeout(r, 500));
          if (standingOnLand()) {
            bot.clearControlStates();
            log(`Bot "${entry.name}" reached shore at ${bot.entity.position.floored()}`);
            return;
          }
          // Blocked (e.g. a wall between us and the target)? Try the next candidate quickly.
          const bp = bot.entity.position;
          const dist = Math.hypot(bp.x - (target.x + 0.5), bp.z - (target.z + 0.5));
          if (dist >= lastDist - 0.1) {
            noProgressMs += 500;
            if (noProgressMs >= 2500) break;
          } else {
            noProgressMs = 0;
          }
          lastDist = Math.min(lastDist, dist);
        }
        bot.clearControlStates();
      }
    } finally {
      bot.clearControlStates();
    }
    if (this.isInWater(bot)) {
      throw new Error('I could not swim out of the water — I may be boxed in by blocks at head height. Place a block next to me at water level, break a block in my way, or lead me out.');
    }
  }

  // Navigation
  async gotoPosition(name: string, x: number, y: number, z: number): Promise<void> {
    const entry = this.get(name);
    const tx = Math.floor(x), ty = Math.floor(y), tz = Math.floor(z);
    // Refuse targets in or on water — the bot can't swim reliably and ends up bobbing or drowning.
    const targetBlock = entry.bot.blockAt(new Vec3(tx, ty, tz));
    const standOnBlock = entry.bot.blockAt(new Vec3(tx, ty - 1, tz));
    if (targetBlock?.name === 'water' || standOnBlock?.name === 'water') {
      throw new Error(`Target (${tx}, ${ty}, ${tz}) is in water — refusing to swim. Pick a position on solid ground, or place blocks to build a walkway and walk on those instead.`);
    }
    await this.escapeWater(entry);
    const goal = new goals.GoalBlock(tx, ty, tz);
    entry.currentGoal = { goal, dynamic: false };
    await entry.bot.pathfinder.goto(goal);
  }

  async gotoNearEntity(name: string, entityName: string, range = 2): Promise<void> {
    const entry = this.get(name);
    const { bot } = entry;
    const entity = bot.nearestEntity((e) =>
      (e.name ?? e.username ?? '').toLowerCase() === entityName.toLowerCase()
    ) ?? bot.nearestEntity((e) =>
      Object.values(bot.players).some((p) =>
        p.username.toLowerCase() === entityName.toLowerCase() && p.entity === e
      )
    );
    if (!entity) throw new Error(`Cannot see "${entityName}" — they may be too far away or in a different area.`);
    await this.escapeWater(entry);
    const goal = new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, range);
    entry.currentGoal = { goal, dynamic: false };
    await bot.pathfinder.goto(goal);
  }

  followEntity(name: string, entityName: string, range = 5): void {
    const entry = this.get(name);
    const { bot } = entry;
    const entity = bot.nearestEntity((e) =>
      (e.name ?? e.username ?? '').toLowerCase() === entityName.toLowerCase()
    ) ?? bot.nearestEntity((e) =>
      Object.values(bot.players).some((p) =>
        p.username.toLowerCase() === entityName.toLowerCase() && p.entity === e
      )
    );
    if (!entity) throw new Error(`Cannot see "${entityName}" — they may be too far away.`);
    const goal = new goals.GoalFollow(entity, range);
    entry.currentGoal = { goal, dynamic: true, followEntity: entity, followBaseRange: range };
    bot.pathfinder.setGoal(goal, true);
  }

  stopNavigation(name: string): void {
    const entry = this.get(name);
    entry.currentGoal = undefined;
    // pathfinder.stop() sets an internal stopPathing flag that causes the next
    // setGoal() call to be silently swallowed (resetPath clears the new goal when
    // stopPathing=true). Use setGoal(null) instead — stops movement and clears
    // the goal without poisoning the flag.
    (entry.bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
    entry.bot.clearControlStates();
  }

  // Containers
  async openContainer(name: string, x: number, y: number, z: number): Promise<string> {
    const entry = this.get(name);
    const { bot } = entry;
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) throw new Error(`No block at (${x}, ${y}, ${z})`);
    const openable = ['chest', 'trapped_chest', 'barrel', 'shulker_box', 'ender_chest',
      'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box', 'light_blue_shulker_box',
      'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box', 'gray_shulker_box',
      'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box', 'blue_shulker_box',
      'brown_shulker_box', 'green_shulker_box', 'red_shulker_box', 'black_shulker_box',
    ];
    if (!openable.some(n => block.name.includes(n.replace(/_/g, '_')))) {
      throw new Error(`Block at (${x}, ${y}, ${z}) is "${block.name}", not a container`);
    }
    if (entry.openWindow) {
      entry.openWindow.close();
      entry.openWindow = undefined;
    }
    // Navigate close enough to interact
    const dist = bot.entity.position.distanceTo(new Vec3(x, y, z));
    if (dist > 4) {
      await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3));
    }
    const window = await bot.openContainer(block);
    entry.openWindow = window as import('mineflayer').Chest;
    const items = (window as import('mineflayer').Chest).containerItems();
    return `Opened ${block.name} at (${x}, ${y}, ${z}). Contains ${items.length} item stacks.`;
  }

  listContainer(name: string): Array<{ slot: number; name: string; count: number }> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    return entry.openWindow.containerItems().map((item) => ({
      slot: item.slot,
      name: item.name,
      count: item.count,
    }));
  }

  async withdrawFromContainer(name: string, itemName: string, count: number): Promise<void> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    const { bot } = entry;
    const item = entry.openWindow.containerItems().find((i) => i.name === itemName);
    if (!item) throw new Error(`"${itemName}" not found in container`);
    await entry.openWindow.withdraw(item.type, null, Math.min(count, item.count));
  }

  async depositToContainer(name: string, itemName: string, count: number): Promise<void> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    const { bot } = entry;
    const item = bot.inventory.items().find((i) => i.name === itemName);
    if (!item) throw new Error(`"${itemName}" not found in inventory`);
    await entry.openWindow.deposit(item.type, null, Math.min(count, item.count));
  }

  closeContainer(name: string): void {
    const entry = this.get(name);
    if (entry.openWindow) {
      entry.openWindow.close();
      entry.openWindow = undefined;
    }
  }

  // World
  findBlocks(name: string, blockName: string, maxDistance: number, count: number) {
    const { bot } = this.get(name);
    const blockId = bot.registry.blocksByName[blockName]?.id;
    if (blockId == null) throw new Error(`Unknown block: "${blockName}"`);
    const positions = bot.findBlocks({ matching: blockId, maxDistance, count });
    return positions.map((p) => ({ x: p.x, y: p.y, z: p.z }));
  }

  getBlockAt(name: string, x: number, y: number, z: number) {
    const { bot } = this.get(name);
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) return null;
    return { name: block.name, type: block.type, x, y, z };
  }

  scanRegion(name: string, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number) {
    const { bot } = this.get(name);
    const results: { name: string; x: number; y: number; z: number }[] = [];
    const [lx, hx] = [Math.floor(Math.min(x1, x2)), Math.floor(Math.max(x1, x2))];
    const [ly, hy] = [Math.floor(Math.min(y1, y2)), Math.floor(Math.max(y1, y2))];
    const [lz, hz] = [Math.floor(Math.min(z1, z2)), Math.floor(Math.max(z1, z2))];
    const volume = (hx - lx + 1) * (hy - ly + 1) * (hz - lz + 1);
    if (volume > 20000) throw new Error(`Region too large (${volume} blocks, max 20000) — scan a smaller box.`);
    for (let x = lx; x <= hx; x++) {
      for (let y = ly; y <= hy; y++) {
        for (let z = lz; z <= hz; z++) {
          const block = bot.blockAt(new Vec3(x, y, z));
          if (block && block.name !== 'air') {
            results.push({ name: block.name, x, y, z });
          }
        }
      }
    }
    return results;
  }

  getNearbyEntities(name: string, maxDistance: number) {
    const { bot } = this.get(name);
    return Object.values(bot.entities)
      .filter((e) => e !== bot.entity)
      .filter((e) => e.position.distanceTo(bot.entity.position) <= maxDistance)
      .map((e) => ({
        id: e.id,
        name: e.username ?? e.name ?? 'unknown',
        type: e.type,
        x: Math.round(e.position.x * 100) / 100,
        y: Math.round(e.position.y * 100) / 100,
        z: Math.round(e.position.z * 100) / 100,
        distance: Math.round(e.position.distanceTo(bot.entity.position) * 100) / 100,
      }))
      .sort((a, b) => a.distance - b.distance);
  }

  // Walk to each dropped item entity nearby so it gets picked up on contact.
  // Drops that can't be reached (e.g. floated into deep water) are skipped.
  async collectDrops(name: string, maxDistance = 16): Promise<string> {
    const entry = this.get(name);
    const { bot } = entry;
    const nearbyDrops = () => Object.values(bot.entities)
      .filter((e) => e.name === 'item' || e.name === 'Item')
      .filter((e) => e.position.distanceTo(bot.entity.position) <= maxDistance)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));

    if (nearbyDrops().length === 0) return 'No dropped items nearby.';

    const failed = new Set<number>();
    let collected = 0;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const target = nearbyDrops().find((e) => !failed.has(e.id));
      if (!target) break;
      const goal = new goals.GoalNear(target.position.x, target.position.y, target.position.z, 1);
      entry.currentGoal = { goal, dynamic: false };
      const gotoPromise = bot.pathfinder.goto(goal);
      gotoPromise.catch(() => {});
      try {
        await Promise.race([
          gotoPromise,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
        ]);
      } catch { /* unreachable or timed out — mark below if still on the ground */ }
      (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
      bot.clearControlStates();
      await new Promise(r => setTimeout(r, 400));
      if (bot.entities[target.id]) failed.add(target.id);
      else collected++;
    }
    entry.currentGoal = undefined;
    const remaining = nearbyDrops().length;
    if (remaining === 0) return `Collected ${collected} dropped item stack(s). None remain nearby.`;
    return `Collected ${collected} dropped item stack(s). ${remaining} stack(s) could not be reached (possibly in water or behind blocks).`;
  }

  // Navigate within reach of a block, with a timeout so we don't get stuck forever.
  // If navigation times out or the pathfinder gives up, we proceed anyway — the action
  // may still succeed if the bot ended up close enough, or fail with a clearer error.
  private async navigateNear(bot: Bot, bx: number, by: number, bz: number, reach = 3): Promise<void> {
    const dist = bot.entity.position.distanceTo(new Vec3(bx, by, bz));
    if (dist <= reach) return;
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(bx, by, bz, reach)).catch(() => {}),
      new Promise<void>(resolve => setTimeout(resolve, 8000)),
    ]);
    (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
    bot.clearControlStates();
  }

  // Digging
  async digBlock(name: string, x: number, y: number, z: number): Promise<void> {
    const { bot } = this.get(name);
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block || block.name === 'air') throw new Error('No diggable block at that position.');
    const eyePos = bot.entity.position.offset(0, 1.62, 0);
    const distToBlock = eyePos.distanceTo(new Vec3(x + 0.5, y + 0.5, z + 0.5));
    if (distToBlock > 5) throw new Error(`Cannot reach "${block.name}" at (${x}, ${y}, ${z}) — ${distToBlock.toFixed(1)} blocks away. Navigate closer first.`);
    if (!bot.canDigBlock(block)) throw new Error(`Cannot dig "${block.name}" with current tool.`);
    await bot.dig(block);
  }

  stopDigging(name: string): void {
    this.get(name).bot.stopDigging();
  }

  // Placing blocks
  async placeBlock(name: string, x: number, y: number, z: number, face: 'top' | 'bottom' | 'north' | 'south' | 'east' | 'west', itemName?: string): Promise<void> {
    const { bot } = this.get(name);
    const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z);
    if (itemName) await this.equipItem(name, itemName, 'hand');
    await this.navigateNear(bot, bx, by, bz, 3);
    const faceVectors: Record<string, Vec3> = {
      top: new Vec3(0, 1, 0),
      bottom: new Vec3(0, -1, 0),
      north: new Vec3(0, 0, -1),
      south: new Vec3(0, 0, 1),
      east: new Vec3(1, 0, 0),
      west: new Vec3(-1, 0, 0),
    };
    const fv = faceVectors[face];
    const newPos = new Vec3(bx + fv.x, by + fv.y, bz + fv.z);
    const refBlock = bot.blockAt(new Vec3(bx, by, bz));
    if (!refBlock || REPLACEABLE_BLOCKS.has(refBlock.name)) throw new Error(`No solid block at (${bx}, ${by}, ${bz}) to place against — check coordinates.`);
    const existing = bot.blockAt(newPos);
    if (existing && !REPLACEABLE_BLOCKS.has(existing.name)) throw new Error(`Position (${newPos.x}, ${newPos.y}, ${newPos.z}) is already occupied by ${existing.name}.`);
    await bot.placeBlock(refBlock, fv);
  }

  // Inventory
  listInventory(name: string) {
    const { bot } = this.get(name);
    return bot.inventory.items().map((item) => ({
      slot: item.slot,
      name: item.name,
      count: item.count,
      displayName: item.displayName,
    }));
  }

  async consumeHeldItem(name: string): Promise<void> {
    const { bot } = this.get(name);
    await bot.consume();
  }

  async equipItem(name: string, itemName: string, destination: 'hand' | 'off-hand' | 'head' | 'torso' | 'legs' | 'feet'): Promise<void> {
    const { bot } = this.get(name);
    const item = bot.inventory.items().find((i) => i.name === itemName);
    if (!item) throw new Error(`Item "${itemName}" not found in inventory.`);
    await bot.equip(item, destination);
  }

  async tossItem(name: string, itemName: string, count?: number): Promise<void> {
    const { bot } = this.get(name);
    const item = bot.inventory.items().find((i) => i.name === itemName);
    if (!item) throw new Error(`Item "${itemName}" not found in inventory.`);
    await bot.toss(item.type, null, count ?? item.count);
  }

  setHotbarSlot(name: string, slot: number): void {
    if (slot < 0 || slot > 8) throw new Error('Hotbar slot must be 0–8.');
    this.get(name).bot.setQuickBarSlot(slot);
  }

  // Chat
  chat(name: string, message: string): void {
    this.get(name).bot.chat(message);
  }

  whisper(name: string, target: string, message: string): void {
    this.get(name).bot.whisper(target, message);
  }

  // Look
  lookAt(name: string, x: number, y: number, z: number): void {
    this.get(name).bot.lookAt(new Vec3(x, y, z));
  }

  // Stats
  getStatus(name: string) {
    const { bot, connected } = this.get(name);
    const pos = bot.entity?.position;
    return {
      connected,
      username: bot.username,
      health: bot.health,
      food: bot.food,
      saturation: bot.foodSaturation,
      oxygen: bot.oxygenLevel,
      position: pos ? { x: Math.round(pos.x * 100) / 100, y: Math.round(pos.y * 100) / 100, z: Math.round(pos.z * 100) / 100 } : null,
      inWater: bot.entity ? this.isInWater(bot) : null,
      // Movement diagnostics: physicsEnabled=false or a non-null vehicle means client-side
      // movement is disabled and no control/pathfinder input will move the bot.
      physicsEnabled: (bot as unknown as { physicsEnabled?: boolean }).physicsEnabled ?? null,
      vehicle: (bot as unknown as { vehicle?: { name?: string; id?: number } | null }).vehicle
        ? { name: (bot as unknown as { vehicle: { name?: string } }).vehicle.name ?? 'unknown', id: (bot as unknown as { vehicle: { id?: number } }).vehicle.id }
        : null,
      onGround: bot.entity?.onGround ?? null,
      velocity: bot.entity?.velocity ? { x: Math.round(bot.entity.velocity.x * 1000) / 1000, y: Math.round(bot.entity.velocity.y * 1000) / 1000, z: Math.round(bot.entity.velocity.z * 1000) / 1000 } : null,
      gameMode: (bot as unknown as { game?: { gameMode?: string } }).game?.gameMode ?? null,
      hotbarSlot: (bot as unknown as { quickBarSlot?: number }).quickBarSlot ?? null,
      heldItem: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
      timeOfDay: bot.time?.timeOfDay ?? null,
      isDay: bot.time?.isDay ?? null,
    };
  }

  // Controls
  setControlState(name: string, control: string, state: boolean): void {
    const valid = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
    if (!valid.includes(control)) throw new Error(`Invalid control "${control}". Valid: ${valid.join(', ')}`);
    this.get(name).bot.setControlState(control as Parameters<Bot['setControlState']>[0], state);
  }

  clearControls(name: string): void {
    this.get(name).bot.clearControlStates();
  }
}
