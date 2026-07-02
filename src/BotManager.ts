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
import { createRequire } from 'module';
const mcData = createRequire(import.meta.url)('minecraft-data')('26.1.2');

const chatLogFile = join(homedir(), 'wilbur-mcp-chat.log');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Parse a varint from a Buffer at offset, returns [value, bytesRead]
function readVarint(buf: Buffer, offset: number): [number, number] {
  let val = 0, shift = 0, i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    val |= (b & 0x7f) << shift;
    shift += 7;
    if (!(b & 0x80)) break;
  }
  return [val, i - offset];
}

// Skip a single slot component, returning new offset after it.
// Throws if the component type is too complex to skip safely.
// Component typeIds are from SlotComponentType in 26.x protocol.json
function skipSlotComponent(typeId: number, buf: Buffer, offset: number): number {
  switch (typeId) {
    // varint value
    case 1: case 2: case 3: case 12: case 19: case 31: case 61: case 71: case 84: case 88: case 89: case 90: case 91: case 92: case 93: case 95: case 96: case 97: case 98: case 99: case 100: {
      const [, l] = readVarint(buf, offset); return offset + l;
    }
    // void (0 bytes)
    case 4: case 20: case 22: case 34: case 44: case 47: case 59: case 72: case 74: case 78: {
      return offset;
    }
    // bool (1 byte)
    case 21: {
      return offset + 1;
    }
    // f32 (4 bytes)
    case 7: case 30: {
      return offset + 4;
    }
    // string (varint length + bytes)
    case 10: case 9: case 35: case 69: case 76: {
      const [len, l] = readVarint(buf, offset); return offset + l + len;
    }
    // bool + bool + f32 (6 bytes): use_effects
    case 5: {
      return offset + 6;
    }
    // enchantments / stored_enchantments: varint count then count×(id varint + level varint)
    case 13: case 41: {
      const [count, cLen] = readVarint(buf, offset); offset += cLen;
      for (let i = 0; i < count; i++) {
        const [, idLen] = readVarint(buf, offset); offset += idLen;
        const [, lvLen] = readVarint(buf, offset); offset += lvLen;
      }
      return offset;
    }
    default:
      throw new Error(`unskippable component ${typeId}`);
  }
}

// Parse 26.x slot format from raw bytes — returns { name, count } or null if empty
function parseSlot26(buf: Buffer, offset = 0): { name: string; count: number } | null {
  if (offset >= buf.length) return null;
  const [count, countLen] = readVarint(buf, offset);
  if (count === 0) return null;
  const [itemId] = readVarint(buf, offset + countLen);
  const item = mcData.items[itemId];
  return { name: item?.name ?? `id:${itemId}`, count };
}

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
  // Manually tracked inventory for 26.x (window_items/set_slot use unparseable NBT)
  trackedSlots: Map<number, { name: string; count: number } | null>;
  trackedHotbarSlot: number;
  // Manually tracked container slots for 26.x
  containerTrackedSlots: Map<number, { name: string; count: number } | null>;
  containerSize: number;
  currentGoal?: { goal: InstanceType<typeof goals.Goal>; dynamic: boolean; followEntity?: object; followBaseRange?: number };
  stuckWatcher?: ReturnType<typeof setInterval>;
  openWindow?: import('mineflayer').Chest;
  stopRequested: boolean;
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

    log(`Creating bot "${params.name}" auth=${params.auth ?? 'offline'}`);

    let bot: Bot;
    try {
      bot = mineflayer.createBot({
        host: params.host,
        port: params.port,
        username: params.username,
        version: params.version,
        auth: params.auth ?? 'offline',
        profilesFolder: accountManager.authCacheDir(),
        onMsaCode: (data: { verification_uri: string; user_code: string }) => {
          log(`MSA device code received, opening browser`);
          const url = `${data.verification_uri}?otc=${data.user_code}`;
          open(url).catch((e: Error) => log(`Failed to open browser: ${e.message}`));
        },
      } as Parameters<typeof mineflayer.createBot>[0]);
    } catch (err) {
      log(`createBot threw: ${err}`);
      this.bots.delete(params.name);
      throw err;
    }

    log(`Bot object created, loading pathfinder`);

    bot.loadPlugin(pathfinder);

    const entry: BotEntry = {
      bot,
      name: params.name,
      host: params.host,
      port: params.port,
      events: [],
      connected: false,
      trackedSlots: new Map(),
      trackedHotbarSlot: 0,
      containerTrackedSlots: new Map(),
      containerSize: 0,
      stopRequested: false,
      conversationHistory: [],
    };

    this.bots.set(params.name, entry);
    log(`Bot "${params.name}" registered in map`);

    // Intercept raw packets before protodef parsing to identify which packet causes errors.
    // setSerializer() is called per state (HANDSHAKING, LOGIN, PLAY), replacing deserializer each time.
    // We wrap setSerializer to hook the deserializer right after it's created for PLAY state.
    type AnyClient = {
      on: (e: string, cb: (...a: unknown[]) => void) => void;
      socket?: { on: (e: string, cb: (...a: unknown[]) => void) => void };
      setSerializer?: (state: string) => void;
      deserializer?: { _transform?: (chunk: Buffer, enc: string, cb: (...a: unknown[]) => void) => void };
    };
    const client = (bot as unknown as { _client: AnyClient })._client;
    if (client) {
      let lastChunk: Buffer | null = null;
      const partialReadSeen = new Set<string>();

      const wrapDeserializerWithCapture = () => {
        const d = client.deserializer;
        if (!d?._transform) return;
        const orig = d._transform.bind(d);
        d._transform = (chunk: Buffer, enc: string, cb: (...a: unknown[]) => void) => {
          lastChunk = chunk;
          let id = 0;
          for (let i = 0; i < Math.min(5, chunk.length); i++) {
            const b = chunk[i];
            id |= (b & 0x7f) << (i * 7);
            if (!(b & 0x80)) break;
          }
          // Wrap cb so errors passed to it (not thrown) are also swallowed.
          // Protodef sometimes calls cb(err) rather than throwing, which would
          // otherwise bypass the try/catch and emit an 'error' on the stream.
          const safeCb = (err?: unknown, ...rest: unknown[]) => {
            if (err) {
              log(`Bot "${params.name}" skipping unparseable 0x${id.toString(16).padStart(2,'0')} (cb): ${err}`);
              cb();
            } else {
              cb(...rest);
            }
          };
          const origConsoleError = console.error;
          const origConsoleLog = console.log;
          console.error = () => {};
          // Intercept console.log to catch PartialReadErrors logged inside FullPacketParser.
          // Deduplicate by packet ID — only log each unique (packetId, errorSummary) once.
          console.log = (...args: unknown[]) => {
            const msg = String(args[0] ?? '');
            if (msg.includes('PartialReadError') || msg.includes('Read error')) {
              const key = `${id}:${msg.split('\n')[0].slice(0, 60)}`;
              if (!partialReadSeen.has(key)) {
                partialReadSeen.add(key);
                log(`Bot "${params.name}" partial-read 0x${id.toString(16).padStart(2,'0')}: ${msg.split('\n')[0]}`);
              }
            } else {
              origConsoleLog(...args);
            }
          };
          try {
            orig(chunk, enc, safeCb);
          } catch (err) {
            // Skip unparseable packets rather than crashing the connection.
            // Common cause: 26.x NBT format in slot components (entity_data etc.)
            log(`Bot "${params.name}" skipping unparseable 0x${id.toString(16).padStart(2,'0')}: ${err}`);
            cb();
          } finally {
            console.error = origConsoleError;
            console.log = origConsoleLog;
          }
        };
      };

      if (client.setSerializer) {
        const origSetSerializer = client.setSerializer.bind(client);
        client.setSerializer = (state: string) => {
          origSetSerializer(state);
          wrapDeserializerWithCapture();
        };
      } else {
        wrapDeserializerWithCapture();
      }

      client.on('error', (err: unknown) => {
        const hexDump = lastChunk ? lastChunk.toString('hex') : 'none';
        log(`Bot "${params.name}" _client error: ${err}\nFailing packet hex: ${hexDump}`);
      });

      // Suppress chat_session_update before login so the server never registers this bot
      // as a signing client. Without this, the bot's Microsoft auth profileKeys cause it to
      // send a session update on login, after which the server expects signed chat and kicks
      // with "Chat had an invalid signature" when unsigned messages arrive.
      // Also zero out acknowledgement fields in chat_message to prevent "Checksum mismatch".
      type WritableClient = AnyClient & { write: (name: string, data: Record<string, unknown>) => void; _session?: unknown; _lastSeenMessages?: { pending: number; offset: number; length: number } };
      const writableClient = client as WritableClient;
      if (writableClient.write) {
        const origClientWrite = writableClient.write.bind(writableClient);
        writableClient.write = (name: string, data: Record<string, unknown>) => {
          if (name === 'chat_session_update') {
            writableClient._session = undefined;
            return;
          }
          if (name === 'chat_message') {
            data = { ...data, offset: 0, acknowledged: Buffer.alloc(3), checksum: 1 };
          }
          origClientWrite(name, data);
        };
      }
      if (client.socket) {
        client.socket.on('error', (err: unknown) => {
          log(`Bot "${params.name}" socket error (suppressed): ${err}`);
        });
      }

      // Track inventory slots manually — 26.x slot NBT format is unparseable by protodef,
      // but the surrounding fields (windowId, slot index, item restBuffer) do parse.
      type SetSlotPacket = { windowId: number; slot: number; item: Buffer };
      client.on('set_slot', (packet: unknown) => {
        const p = packet as SetSlotPacket;
        const openWinId = entry.openWindow ? (entry.openWindow as unknown as { id: number }).id : null;
        if (p.windowId === 0 || p.windowId === -2) {
          entry.trackedSlots.set(p.slot, parseSlot26(p.item));
        } else if (entry.openWindow && p.windowId === openWinId) {
          if (p.slot < entry.containerSize) {
            // Container slot changed
            entry.containerTrackedSlots.set(p.slot, parseSlot26(p.item));
          } else {
            // Player inventory embedded in container window — map back to trackedSlots index
            // containerSize+0..+26 → inventory slots 9–35
            // containerSize+27..+35 → hotbar slots 36–44
            const offset = p.slot - entry.containerSize;
            const invSlot = offset < 27 ? offset + 9 : offset - 27 + 36;

            entry.trackedSlots.set(invSlot, parseSlot26(p.item));
          }
        } else {

        }
      });

      type WindowItemsPacket = { windowId: number; items: Buffer };
      client.on('window_items', (packet: unknown) => {
        const p = packet as WindowItemsPacket;
        const isContainer = p.windowId !== 0;
        const targetMap = isContainer ? entry.containerTrackedSlots : entry.trackedSlots;
        if (isContainer) targetMap.clear();
        const buf = p.items;
        let offset = 0;
        const [slotCount, scLen] = readVarint(buf, offset);
        offset += scLen;
        for (let i = 0; i < slotCount && offset < buf.length; i++) {
          const [count, cLen] = readVarint(buf, offset);
          offset += cLen;
          if (count === 0) {
            targetMap.set(i, null);
            // Container window: also sync empty player inventory slots back to trackedSlots
            if (isContainer && entry.containerSize > 0 && i >= entry.containerSize) {
              const o = i - entry.containerSize;
              const invSlot = o < 27 ? o + 9 : o - 27 + 36;
              entry.trackedSlots.set(invSlot, null);
            }
            continue;
          }
          const [itemId, iLen] = readVarint(buf, offset);
          offset += iLen;
          const [addCount, aLen] = readVarint(buf, offset);
          offset += aLen;
          const [removeCount, rLen] = readVarint(buf, offset);
          offset += rLen;
          const item = mcData.items[itemId];
          const itemName = item?.name ?? `id:${itemId}`;
          if (addCount > 0 || removeCount > 0) {
            let skipOk = true;
            try {
              for (let c = 0; c < addCount; c++) {
                const [typeId, tLen] = readVarint(buf, offset); offset += tLen;
                offset = skipSlotComponent(typeId, buf, offset);
              }
              for (let c = 0; c < removeCount; c++) {
                const [, rLen2] = readVarint(buf, offset); offset += rLen2;
              }
            } catch {
              skipOk = false;
            }
            targetMap.set(i, { name: itemName, count });
            // Container window: also sync player inventory slots back to trackedSlots
            if (isContainer && entry.containerSize > 0 && i >= entry.containerSize) {
              const o = i - entry.containerSize;
              const invSlot = o < 27 ? o + 9 : o - 27 + 36;

              entry.trackedSlots.set(invSlot, { name: itemName, count });
            }
            if (!skipOk) break;
            continue;
          }
          targetMap.set(i, { name: itemName, count });
          // Container window: sync no-component items to trackedSlots too
          if (isContainer && entry.containerSize > 0 && i >= entry.containerSize) {
            const o = i - entry.containerSize;
            const invSlot = o < 27 ? o + 9 : o - 27 + 36;
            entry.trackedSlots.set(invSlot, { name: itemName, count });
          }
        }
      });

      type HeldItemPacket = { slot: number };
      client.on('held_item_slot', (packet: unknown) => {
        entry.trackedHotbarSlot = (packet as HeldItemPacket).slot;
      });
    }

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

      // Step-up jump helper: the pathfinder's canWalkJump simulation returns false on 26.x
      // for valid 1-block step-ups. This listener runs after the pathfinder's own physicsTick
      // handler. When the next path node is ~1 block higher it:
      //   - forces forward+jump while the bot has some run-up room (xzDist > 0.8)
      //   - backs the bot up when it's pressed against the wall (xzDist < 0.5) so the
      //     next forward jump has enough clearance to clear the cliff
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

          // Escape hatch: if airborne for too long, reset so pathfinder can try a different approach.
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
      log(`Bot "${params.name}" error: ${err.message}`);
      this.pushEvent(entry, 'error', { message: err.message });
    });

    bot.on('end', (reason) => {
      log(`Bot "${params.name}" ended: ${reason}`);
      entry.connected = false;
      if (entry.stuckWatcher) { clearInterval(entry.stuckWatcher); entry.stuckWatcher = undefined; }
      this.pushEvent(entry, 'disconnected', { message: `Connection ended: ${reason}` });
      // Auto-reconnect after 5 seconds unless the bot was intentionally removed
      setTimeout(() => {
        if (!this.bots.has(params.name)) return;
        log(`Bot "${params.name}" reconnecting after disconnect (${reason})...`);
        this.bots.delete(params.name);
        try {
          this.connect(params);
        } catch (err) {
          log(`Bot "${params.name}" reconnect failed: ${err}`);
        }
      }, 5000);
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

  requestStop(name: string): void {
    const entry = this.get(name);
    entry.stopRequested = true;
    (entry.bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
    entry.bot.clearControlStates();
    entry.currentGoal = undefined;
  }

  private startStuckWatcher(bot: Bot, entry: BotEntry) {
    bot.on('goal_reached', () => { entry.currentGoal = undefined; });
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
      const prevSlot = entry.trackedHotbarSlot;
      try {
        const foods = (bot.registry as unknown as { foodsByName?: Record<string, unknown> }).foodsByName ?? {};
        // 26.x: bot.inventory is unreliable (may hold synthetic items with broken names) —
        // find food in the manually tracked slots and equip through the tracked path.
        let foodName: string | undefined;
        for (const [, item] of entry.trackedSlots) {
          if (item && item.name in foods) { foodName = item.name; break; }
        }
        if (!foodName) return;
        await this.equipItem(entry.name, foodName, 'hand');
        await bot.consume();
        // set_slot after eating may fail to parse — decrement the tracked count eagerly
        const heldSlot = 36 + entry.trackedHotbarSlot;
        const held = entry.trackedSlots.get(heldSlot);
        if (held && held.name === foodName) {
          entry.trackedSlots.set(heldSlot, held.count > 1 ? { name: held.name, count: held.count - 1 } : null);
        }
        log(`Bot "${entry.name}" ate ${foodName} (food: ${bot.food}/20)`);
      } catch { /* couldn't eat — retry after cooldown */ }
      finally {
        bot.setQuickBarSlot(prevSlot);
        entry.trackedHotbarSlot = prevSlot;
        eating = false;
      }
    });
  }

  // Navigation — awaits completion, rejects with "Stuck" if no movement for 5s
  private async awaitNavigation(bot: Bot, entry: BotEntry, goal: InstanceType<typeof goals.Goal>, dynamic = false): Promise<void> {
    entry.currentGoal = { goal, dynamic };
    bot.pathfinder.setGoal(goal, dynamic);

    return new Promise((resolve, reject) => {
      let lastPos = bot.entity.position.clone();
      let stuckMs = 0;
      const POLL_MS = 500;
      const STUCK_LIMIT_MS = 5000;

      const interval = setInterval(() => {
        if (!entry.currentGoal) {
          // goal_reached fired and cleared currentGoal
          clearInterval(interval);
          resolve();
          return;
        }
        const pos = bot.entity.position;
        const moved = pos.distanceTo(lastPos);
        lastPos = pos.clone();
        if (moved < 0.3) {
          stuckMs += POLL_MS;
          if (stuckMs >= STUCK_LIMIT_MS) {
            clearInterval(interval);
            (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
            entry.currentGoal = undefined;
            reject(new Error('Stuck: no movement for 5 seconds'));
          }
        } else {
          stuckMs = 0;
        }
      }, POLL_MS);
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
    await this.awaitNavigation(entry.bot, entry, goal);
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
    await this.awaitNavigation(bot, entry, goal);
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
    if (!openable.some(n => block.name.includes(n))) {
      throw new Error(`Block at (${x}, ${y}, ${z}) is "${block.name}", not a container`);
    }
    if (entry.openWindow) {
      entry.openWindow.close();
      entry.openWindow = undefined;
    }
    const dist = bot.entity.position.distanceTo(new Vec3(x, y, z));
    if (dist > 4) {
      await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3));
    }
    entry.containerTrackedSlots.clear();
    const window = await bot.openContainer(block);
    entry.openWindow = window as import('mineflayer').Chest;
    // Give the window_items packet a tick to be processed
    await new Promise(r => setTimeout(r, 100));
    const containerSize = (window as unknown as { inventoryStart: number }).inventoryStart ?? entry.containerTrackedSlots.size;
    entry.containerSize = containerSize;
    const itemCount = Array.from(entry.containerTrackedSlots.entries()).filter(([slot, v]) => v && slot < containerSize).length;
    return `Opened ${block.name} at (${x}, ${y}, ${z}). Contains ${itemCount} item stacks.`;
  }

  listContainer(name: string): Array<{ slot: number; name: string; count: number }> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    const result: Array<{ slot: number; name: string; count: number }> = [];
    for (const [slot, item] of entry.containerTrackedSlots) {
      if (item && slot < entry.containerSize) result.push({ slot, name: item.name, count: item.count });
    }
    return result;
  }

  async withdrawFromContainer(name: string, itemName: string, count: number): Promise<void> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    // Find item in the container portion of tracked slots
    const tracked = Array.from(entry.containerTrackedSlots.entries())
      .find(([slot, v]) => v?.name === itemName && slot < entry.containerSize);
    if (!tracked) throw new Error(`"${itemName}" not found in container`);
    const [containerSlot] = tracked;
    // Shift-click the container slot — server moves the stack to inventory without a client-side fullness check
    await entry.bot.clickWindow(containerSlot, 0, 1);
  }

  async depositToContainer(name: string, itemName: string, count: number): Promise<void> {
    const entry = this.get(name);
    if (!entry.openWindow) throw new Error('No container is open. Call open_container first.');
    // Use trackedSlots (not bot.inventory.items()) — mineflayer can't parse 26.x slot names
    const invEntry = Array.from(entry.trackedSlots.entries()).find(([, v]) => v?.name === itemName);
    if (!invEntry) throw new Error(`"${itemName}" not found in inventory`);
    const [invSlot] = invEntry;
    // Map bot inventory slot index to window slot index:
    //   slots 9–35 (main inventory) → containerSize + (slot - 9)
    //   slots 36–44 (hotbar)        → containerSize + 27 + (slot - 36)
    const windowSlot = invSlot >= 36
      ? entry.containerSize + 27 + (invSlot - 36)
      : entry.containerSize + (invSlot - 9);
    await entry.bot.clickWindow(windowSlot, 0, 1);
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
  private bestToolForBlock(blockName: string, trackedSlots: BotEntry['trackedSlots']): string | null {
    const PICKAXE_BLOCKS = /stone|ore|granite|diorite|andesite|deepslate|cobblestone|sandstone|brick|purpur|terracotta|concrete|quartz|nether|basalt|blackstone|calcite|tuff/;
    const AXE_BLOCKS = /log|wood|plank|bamboo|fence|door|trapdoor|chest|barrel|sign|ladder|bookshelf/;
    const SHOVEL_BLOCKS = /dirt|grass|gravel|sand|soul|mycelium|podzol|clay|snow|mud/;

    let toolType: string | null = null;
    if (PICKAXE_BLOCKS.test(blockName)) toolType = 'pickaxe';
    else if (AXE_BLOCKS.test(blockName)) toolType = 'axe';
    else if (SHOVEL_BLOCKS.test(blockName)) toolType = 'shovel';
    if (!toolType) return null;

    // Prefer the best tier available in tracked inventory
    const tiers = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
    for (const tier of tiers) {
      const toolName = `${tier}_${toolType}`;
      for (const item of trackedSlots.values()) {
        if (item?.name === toolName) return toolName;
      }
    }
    return null;
  }

  async digBlock(name: string, x: number, y: number, z: number): Promise<void> {
    const { bot, trackedSlots, trackedHotbarSlot } = this.get(name);
    const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z);
    await this.navigateNear(bot, bx, by, bz, 3);
    (bot.pathfinder as unknown as { setGoal: (g: null) => void }).setGoal(null);
    const block = bot.blockAt(new Vec3(bx, by, bz));
    if (!block || block.name === 'air') throw new Error('No diggable block at that position.');
    const tool = this.bestToolForBlock(block.name, trackedSlots);
    if (tool) {
      await this.equipItem(name, tool, 'hand').catch(() => {});
      await sleep(100); // let server process the slot change before dig starts
    }
    const currentEntry = this.get(name);
    const heldAfterEquip = trackedSlots.get(36 + currentEntry.trackedHotbarSlot);

    // bot.inventory.slots is never populated on 26.x (protodef can't parse item NBT),
    // so bot.heldItem is always null. Inject a synthetic Item so bot.dig() computes
    // the correct break time instead of defaulting to bare-hands speed.
    // bot.heldItem exists on 26.x but has null/broken fields (protodef can't parse NBT).
    // Replace it with a synthetic item so bot.dig() computes the correct break time.
    if (heldAfterEquip && !bot.heldItem?.name) {
      const registry = (bot as unknown as { registry?: { itemsByName?: Record<string, { id: number }> } }).registry;
      const itemData = registry?.itemsByName?.[heldAfterEquip.name];
      if (itemData) {
        const PrismarineItem = createRequire(import.meta.url)('prismarine-item')('1.21.1');
        bot.inventory.slots[36 + currentEntry.trackedHotbarSlot] = new PrismarineItem(itemData.id, heldAfterEquip?.count ?? 1);
      }
    }

    const eyePos = bot.entity.position.offset(0, 1.62, 0);
    const distToBlock = eyePos.distanceTo(new Vec3(bx + 0.5, by + 0.5, bz + 0.5));
    if (distToBlock > 5) throw new Error(`Cannot reach "${block.name}" at (${bx}, ${by}, ${bz}) — ${distToBlock.toFixed(1)} blocks away. Navigate closer first.`);
    if (!bot.canDigBlock(block)) throw new Error(`Cannot dig "${block.name}" with current tool.`);
    await bot.dig(block, true);
  }

  stopDigging(name: string): void {
    this.get(name).bot.stopDigging();
  }

  // Placing blocks
  async placeBlock(name: string, x: number, y: number, z: number, face: 'top' | 'bottom' | 'north' | 'south' | 'east' | 'west' = 'top', itemName?: string): Promise<void> {
    const { bot } = this.get(name);
    const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z);
    if (itemName) {
      await this.equipItem(name, itemName, 'hand');
      // Verify we actually have the item after equipping
      const afterEquip = this.get(name);
      const heldAfter = afterEquip.trackedSlots.get(36 + afterEquip.trackedHotbarSlot);
      if (!heldAfter || heldAfter.name !== itemName) {
        throw new Error(`No ${itemName} in inventory — cannot place block.`);
      }
    }

    // If no item_name was given, verify something is actually in hand before wasting time navigating.
    if (!itemName) {
      const e = this.get(name);
      const held = e.trackedSlots.size > 0
        ? e.trackedSlots.get(36 + e.trackedHotbarSlot)
        : (e.bot.heldItem ? { name: e.bot.heldItem.name } : null);
      if (!held?.name) throw new Error('Nothing in hand — specify item_name to auto-equip.');
    }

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

    await this.navigateNear(bot, bx, by, bz, 4.5);

    // For top-face placements: if the bot is standing exactly where the new block would go,
    // the server silently rejects it. Step aside.
    if (face === 'top') {
      const bp = bot.entity.position;
      const botFeetY = Math.floor(bp.y);
      const botX = Math.round(bp.x - 0.5);
      const botZ = Math.round(bp.z - 0.5);
      if (botFeetY === by + 1 && botX === bx && botZ === bz) {
        await bot.pathfinder.goto(new goals.GoalNear(bx + 1, by, bz, 1)).catch(() => {});
      }
    }

    const refBlock = bot.blockAt(new Vec3(bx, by, bz));
    if (!refBlock || REPLACEABLE_BLOCKS.has(refBlock.name)) throw new Error(`No solid block at (${bx}, ${by}, ${bz}) to place against — check coordinates.`);
    const existing = bot.blockAt(newPos);
    if (existing && !REPLACEABLE_BLOCKS.has(existing.name)) throw new Error(`Position (${newPos.x}, ${newPos.y}, ${newPos.z}) is already occupied by ${existing.name}.`);

    // 26.x: bot.heldItem has broken fields so bot.placeBlock() sends an empty-handed packet
    // that the server silently rejects. Inject a synthetic item just like we do for dig.
    const currentEntry = this.get(name);
    const heldTracked = currentEntry.trackedSlots.get(36 + currentEntry.trackedHotbarSlot);
    if (heldTracked && !bot.heldItem?.name) {
      const registry = (bot as unknown as { registry?: { itemsByName?: Record<string, { id: number }> } }).registry;
      const itemData = registry?.itemsByName?.[heldTracked.name];
      if (itemData) {
        const PrismarineItem = createRequire(import.meta.url)('prismarine-item')('1.21.1');
        bot.inventory.slots[36 + currentEntry.trackedHotbarSlot] = new PrismarineItem(itemData.id, heldTracked.count ?? 1);
      }
    }

    try {
      await bot.placeBlock(refBlock, fv);
      // Normal success: block_change already updated the world with the correct 26.x
      // state ID — do NOT call updateWorldModel here or we overwrite it with the wrong
      // 1.21.1 minStateId, corrupting the pathfinder's physics simulation.
    } catch (e) {
      // 26.x: blockUpdate times out when block_change never arrives. The block was placed
      // server-side but the world model wasn't updated. Set it manually so the pathfinder
      // knows the spot is now solid.
      const msg = (e as Error).message ?? '';
      if (msg.includes('blockUpdate') && msg.includes('timeout')) {
        // 26.x: block_change packet can't be parsed so the update never arrives.
        // But if nothing was in hand, the server actually rejected the placement — don't swallow it.
        const heldName = heldTracked?.name ?? itemName;
        if (!heldName) throw new Error('Block placement failed — nothing in hand.');
        this.updateWorldModel(bot, newPos, heldName);
        // Fall through to decrement trackedSlots below.
      } else {
        throw e;
      }
    }

    // On 26.x the server's set_slot packet after a placement can fail to parse (broken NBT),
    // leaving trackedSlots with a stale count. Decrement eagerly so the bot knows when it
    // runs out of blocks.
    if (heldTracked) {
      const heldSlot = 36 + currentEntry.trackedHotbarSlot;
      const newCount = heldTracked.count - 1;
      currentEntry.trackedSlots.set(heldSlot, newCount > 0 ? { name: heldTracked.name, count: newCount } : null);
    }
  }

  // After placing a block on 26.x, blockUpdate packets can't be parsed so the world model
  // stays stale. Manually mark the position as solid so the pathfinder avoids it.
  private updateWorldModel(bot: Bot, pos: Vec3, blockName?: string): void {
    if (!blockName) return;
    const registry = (bot as unknown as { registry?: { blocksByName?: Record<string, { minStateId: number }> } }).registry;
    const blockData = registry?.blocksByName?.[blockName];
    if (!blockData) return;
    (bot.world as unknown as { setBlockStateId(pos: Vec3, stateId: number): void })
      .setBlockStateId(pos, blockData.minStateId);
  }

  // Inventory
  listInventory(name: string) {
    const { bot, trackedSlots } = this.get(name);
    // Prefer tracked slots (accurate for 26.x); fall back to mineflayer's inventory
    if (trackedSlots.size > 0) {
      return Array.from(trackedSlots.entries())
        .filter(([, v]) => v !== null)
        .map(([slot, v]) => ({ slot, name: v!.name, count: v!.count }));
    }
    return bot.inventory.items().map((item) => ({
      slot: item.slot,
      name: item.name,
      count: item.count,
    }));
  }

  async consumeHeldItem(name: string): Promise<void> {
    const { bot } = this.get(name);
    await bot.consume();
  }

  async equipItem(name: string, itemName: string, destination: 'hand' | 'off-hand' | 'head' | 'torso' | 'legs' | 'feet'): Promise<void> {
    const entry = this.get(name);
    const { bot, trackedSlots } = entry;
    const trackedHotbarSlot = entry.trackedHotbarSlot;
    if (destination === 'hand' && trackedSlots.size > 0) {
      for (const [slot, item] of trackedSlots) {
        if (item?.name !== itemName) continue;
        // Item already in hotbar — just select it
        if (slot >= 36 && slot <= 44) {
          const hotbarIdx = slot - 36;
          bot.setQuickBarSlot(hotbarIdx);
          entry.trackedHotbarSlot = hotbarIdx;
          return;
        }
        // Item in main inventory (9-35) — hotbar-swap it into the current hotbar slot.
        // action=2 (hotbar swap) with button=hotbar index swaps the two slots server-side.
        if (slot >= 9 && slot <= 35) {
          await bot.clickWindow(slot, trackedHotbarSlot, 2);
          bot.setQuickBarSlot(trackedHotbarSlot);
          // Mirror the server-side swap in trackedSlots — the set_slot packets confirming it
          // often fail to parse on 26.x, and placeBlock verifies the held item against this map.
          const hotbarSlotIdx = 36 + trackedHotbarSlot;
          const prevHotbarItem = trackedSlots.get(hotbarSlotIdx) ?? null;
          trackedSlots.set(hotbarSlotIdx, item);
          trackedSlots.set(slot, prevHotbarItem);
          // trackedHotbarSlot stays the same; the item is now at that hotbar slot
          return;
        }
      }
    }
    // Fall back to mineflayer equip (works on vanilla servers with normal inventory sync)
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
    const entry = this.get(name);
    entry.bot.setQuickBarSlot(slot);
    entry.trackedHotbarSlot = slot;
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
    const { bot, connected, trackedSlots, trackedHotbarSlot } = this.get(name);
    const pos = bot.entity?.position;
    // Hotbar slots are inventory slots 36–44 in the protocol; trackedHotbarSlot is 0–8
    const heldSlotIndex = 36 + trackedHotbarSlot;
    const heldItem = trackedSlots.get(heldSlotIndex) ?? (bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null);
    return {
      connected,
      username: bot.username,
      health: bot.health,
      food: bot.food,
      saturation: bot.foodSaturation,
      oxygen: bot.oxygenLevel,
      position: pos ? { x: Math.round(pos.x * 100) / 100, y: Math.round(pos.y * 100) / 100, z: Math.round(pos.z * 100) / 100 } : null,
      groundY: pos ? (() => {
        const fx = Math.floor(pos.x), fz = Math.floor(pos.z);
        for (let y = Math.floor(pos.y); y >= Math.floor(pos.y) - 5; y--) {
          const b = bot.blockAt(new Vec3(fx, y, fz));
          if (b && b.name !== 'air') return y;
        }
        return Math.floor(pos.y) - 1;
      })() : null,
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
      hotbarSlot: trackedHotbarSlot,
      heldItem,
      timeOfDay: bot.time?.timeOfDay ?? null,
      isDay: bot.time?.isDay ?? null,
    };
  }

  // Controls
  async setControlState(name: string, control: string, state: boolean, durationMs = 0): Promise<void> {
    const valid = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
    if (!valid.includes(control)) throw new Error(`Invalid control "${control}". Valid: ${valid.join(', ')}`);
    this.get(name).bot.setControlState(control as Parameters<Bot['setControlState']>[0], state);
    if (durationMs > 0) {
      await new Promise(r => setTimeout(r, durationMs));
      this.get(name).bot.setControlState(control as Parameters<Bot['setControlState']>[0], false);
    }
  }

  clearControls(name: string): void {
    this.get(name).bot.clearControlStates();
  }
}
