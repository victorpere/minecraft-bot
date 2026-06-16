# WilburMCP

Node.js app that connects Minecraft bots via mineflayer to a Minecraft server, exposing an MCP server over HTTP/SSE so Claude Desktop can control the bot.

## Running

```
npm run dev        # build + run with nodemon (auto-restarts on src/ changes)
```

Claude Desktop connects via mcp-remote: `npx mcp-remote http://localhost:3456/sse`

## Branch strategy

Three long-lived branches with a strict separation of concerns:

| Branch | Purpose |
|--------|---------|
| `main` | Stable, clean code. Target for releases. |
| `features` | New bot capabilities (agent tools, chat features, navigation, inventory). No version-specific hacks. |
| `mineflayer-26x` | Everything in `features` **plus** compatibility shims for Minecraft 26.x (protodef packet workarounds, manual inventory tracking via raw packets, etc.). This is the branch that actually runs against the 26.1.2 server. |

### Rules

- **New features** go on `features` first, then cherry-pick to `mineflayer-26x`.
- **26.x-specific fixes** (packet parsing, NBT workarounds, `minecraft-data` lookups) go on `mineflayer-26x` only — never cherry-pick these to `features` or `main`.
- **Merging to main**: merge `features` → `main`, not `mineflayer-26x` → `main`.
- **Commit after every change** — one logical commit per change so cherry-picks stay clean.

### What counts as a 26.x compatibility commit (do NOT cherry-pick to features)

- Manual slot tracking via raw `set_slot` / `window_items` packets
- `parseSlot26` / `readVarint` helpers for NBT component parsing
- `createRequire('minecraft-data')` imports used only for slot ID lookups
- `_transform` wrapper that suppresses protodef `PartialReadError`
- `console.error` / `process.stderr` redirects for protodef noise
- Any code referencing `'26.1.2'` version strings

### What counts as a feature (safe to cherry-pick to features)

- Agent tools (`list_inventory`, `consume_item`, `place_block`, `equip_item`, etc.)
- Chat logging, chat deduplication, concurrent agent loop guard
- Inventory / held-item info in the agent system prompt
- Nickname support, auto-connect, dotenv support
- Navigation / stuck recovery improvements
- AgentLoop fixes (end_turn text reply, tool call flow)

## Config

- `config/accounts.json` — bot account profiles (gitignored, never committed)
- `.env` — `ANTHROPIC_API_KEY` (gitignored, never committed)
- Logs: `~/wilbur-mcp-debug.log` and `~/wilbur-mcp-chat.log` (truncated on each start)

## Constraints

- `canDig` must remain `false` — the pathfinder must never dig blocks to navigate
- The bot may break blocks only when explicitly instructed via the `dig_block` agent tool
- API key stays in `.env`, never hardcoded
