# SK Moderator

A premium single-host Discord moderation bot and operations dashboard for Shadow Kings.

## Core capabilities

- Discord.js v14 moderation commands with shared Prefix and Slash execution.
- Do Not Disturb (DND) presence with the activity text "Dev by Abdelalim".
- Moderator-role policy and a separate Administrator Roles policy for announcements.
- Interactive Help Command Center with eight category views.
- Prefix-free custom aliases, for example adding `Cls` to `clear` allows `Cls 20`.
- Player tracking with selectable Channel, DM, or Both notifications.
- Retry-aware tracker delivery with per-destination delivery state and join-session deduplication.
- SK Serverlist room metadata, direct room links where available, and honest observed-duration fallback.
- Administrator-only `announce` / `broadcast` with opt-in mass mentions.
- Direct Discord hosting for the existing SK Fleet Tools Duel presets, with server-owner-managed user/role access.
- Configurable audit-log channels, warnings, avatar snapshots, and new-game alerts.
- OAuth dashboard state scoped to servers the signed-in user can manage; STATUS_TOKEN is read-only.
- Checksummed SQLite-backed bot-state snapshots with an atomic `state.json` compatibility mirror under `BOT_DATA_DIR`.
- Optional SK AI Assistant in `src/ai/`, disabled by default, with Groq/Cloudflare inference, contextual tool execution, SQLite server memory/audit, owner-direct supported actions, confirmation-gated admin actions, and bounded role-targeted DM campaigns.

This project intentionally remains a **single-host deployment**. Redis, Upstash, and distributed failover are not used.

## License

Released under the [MIT License](LICENSE).

## Requirements

- Node.js 26.13.0 (pinned consistently in package.json, CI and the production container).
- A Discord application and bot token.
- A host that can keep a Node.js process running.

## Install and run locally

```powershell
npm ci
npm run check
npm test
$env:DISCORD_TOKEN = "your-discord-bot-token"
$env:BOT_DATA_DIR = "$PWD\data"
node server.mjs
```

The dashboard listens on `http://localhost:3000` by default.

## Commands

### Moderation

`/ban`, `/unban`, `/kick`, `/mute`, `/unmute`, `/warn`, `/warnings`, `/removewarn`.

### Members and channels

`/clear`, `/lock`, `/unlock`, `/slowmode`, `/nick`, `/role`, `/move`.

### Diagnostics

`/ping` and `!ping` show the live Discord WebSocket heartbeat ping and the bot-side command handling time. If Discord has not provided a heartbeat measurement yet, Gateway Ping displays `—`; the bot never substitutes a fabricated value. Bot Response is local handler time up to the reply, not a full network round-trip measurement.

### SK AI Assistant (optional)

Enable with `SK_AI_ENABLED=true` after configuring verified provider credentials. The assistant uses bounded per-user conversation context (up to 16 messages, with a 30-minute inactivity window) and a shared SQLite knowledge store for up to 100 approved, non-sensitive server facts. Ask it to remember a server fact when an administrator wants that information available in future conversations. This is persistent retrieval memory, not automatic model-weight training; raw member conversations are not promoted into shared knowledge. In the configured `#ai-chat` channel (ID `1579967386025468025` by default), every server member can chat without mentioning the bot; elsewhere, mention the bot or use `/ai`. The actual Discord server owner can tell SK AI to `turn public chat off` or `turn public chat on`; this changes only the bot's channel access exception and is stored persistently in SQLite. Administrators can update server instructions with `/ai-settings`. The AI feature is isolated from existing moderation commands. The verified guild owner can execute supported actions directly; other administrators receive a requester-bound, one-time confirmation that expires after two minutes. The assistant also supports explicitly role-scoped DM announcements: exact roles combine with OR logic, recipients are deduplicated, bots are excluded, each DM can mention only its recipient, and campaign cooldown/idempotency prevents accidental repeat sends. When `active_only` is requested, the default signal is Discord online/idle presence as a community-activity proxy, not proof of a live Starblast session; this can be changed with `SK_AI_DM_ACTIVE_FALLBACK`.

- [Architecture](docs/SK_AI_ARCHITECTURE.md)
- [Security model](docs/SK_AI_SECURITY.md)
- [Provider limits and privacy](docs/SK_AI_PROVIDERS.md)
- [Deployment and manual setup](docs/SK_AI_DEPLOYMENT.md)
- [Commands and tools](docs/SK_AI_COMMANDS.md)
- [Troubleshooting](docs/SK_AI_TROUBLESHOOTING.md)

### SK tracking

`/track`, `/tracklist`, `/newgamedetect` (Channel, DM, or Both; select a text channel and an optional DM recipient).

Prefix examples:

```text
!track "PlayerName" forever dm
!track "PlayerName" 3 channel #game-alerts
!track "PlayerName" forever both #game-alerts
!tracklist
```

For backwards compatibility, omitting the destination keeps the previous dual-delivery behavior and uses the current channel for channel notifications. Tracker DMs are sent to the person who created the tracker. Finite notification counts are consumed only after every selected destination succeeds.

Room start timestamps are used only when present in the serverlist response. Otherwise, the embed reports "Observed by SK for" based on the bot's first persisted observation of that room; this is not represented as the real game duration.

### SK Fleet Duel hosting

The server owner is the only authorized host by default. Discord Administrator and moderator permissions do not grant Duel access.

```text
!duel info
!duel host EU-1
!duel host NA-1
!duel host AS-1
!duel access grant @user
!duel access grant @role
!duel access revoke @user
!duel access revoke @role
!duel access list
```

The equivalent slash commands are available under `/duel`. Access grants are stored in the bot's persistent `BOT_DATA_DIR` state file. The bot calls the authenticated SK Serverlist gateway, which starts the same SK Duel backend session as Fleet Tools; it does not create a parallel hosting engine. A successful reply requires a backend-confirmed Starblast invitation.

Required Railway variables:

```env
SK_FLEET_BOT_SECRET=<same-long-random-secret-configured-in-Cloudflare>
SK_FLEET_BOT_URL=https://sk-serverlist.pages.dev/api/bot/duel/host
```

Configure the matching `DUEL_BOT_SECRET` Cloudflare Pages secret and `DUEL_BOT_GUILD_IDS` allowlist on the Serverlist Worker. The gateway also requires the existing `HOST_API_URL` and `HOST_API_SECRET` bindings to reach the private Railway Duel host. Keep the bot secret identical on Railway and Cloudflare, at least 32 characters, and never commit it.


```text
!alias clear Cls add
Cls 20
!alias clear Cls remove
```

Only explicitly registered custom aliases trigger commands without a prefix. They are case-insensitive and cannot shadow built-in commands or another custom alias.

### Administrator announcements

Use `/announce` or:

```text
!announce channel #announcements Your message here
!announce dm @user Your private message
!announce channel #announcements Maintenance starts in 10 minutes --mass
```

Only the server owner, members with native Administrator permission, or members with a role configured in **Administrator Roles** can use this command. Moderator permissions do not grant announcement access. User and role mentions are allowlisted; `@here` and `@everyone` require the explicit `--mass` flag (or the Slash Command opt-in).

### Help

`/help` and `!help` open an interactive command menu with eight categories, including Diagnostics. Only the user who opened the menu can change its category.

## Dashboard configuration

The Moderation Rules panel supports:

- Moderator Roles.
- Administrator Roles.
- Command enabled/disabled state.
- Per-command allowed/ignored roles and channels.
- Per-command custom aliases.
- Logging channels and new-game alert configuration.

Role IDs must be comma-separated. The config API validates and saves `adminRoles` separately from `modRoles`.

## Environment variables

Required:

```env
DISCORD_TOKEN=your-discord-bot-token
```

Recommended:

```env
PORT=3000
BOT_DATA_DIR=./data
DASHBOARD_TOKEN=long-random-dashboard-token
STATUS_TOKEN=another-long-random-status-token
SK_SERVERLIST_URL=https://sk-serverlist.pages.dev/
SK_POLL_MS=12000
```

Optional OAuth2 dashboard login:

```env
DISCORD_CLIENT_ID=your-client-id
DISCORD_CLIENT_SECRET=your-client-secret
DISCORD_REDIRECT_URI=https://your-domain.example/auth/discord/callback
```

Never commit `.env`, runtime data, Discord tokens, or OAuth secrets.

## Discord application requirements

Enable these Gateway Intents:

- Guilds
- Guild Members
- Guild Messages
- Message Content
- Guild Presences
- Guild Voice States

The bot needs the permissions appropriate to enabled commands, including View Channels, Send Messages, Embed Links, Read Message History, Manage Messages, Manage Channels, Manage Roles, Kick Members, Ban Members, Moderate Members, Move Members, and View Audit Log. The bot role must be above members it moderates.

## Community commands

- `Bot. hi` / `Bot hi`: message the AI as if you mentioned the bot directly.
- Built-in and custom aliases can be used without the configured prefix (for example, `give` and `newdetect`). Canonical command names still use the prefix to avoid intercepting ordinary chat.
- `/newdetect` or `/newgamedetect`: choose Channel, DM, or Both; set a destination and optional `@here` / `@everyone` ping. The bot validates permissions and sends a setup test before enabling.
- `/clear amount:1000` or `!clear msg 1000`: delete up to 1,000 messages.
- `/purge`: filter by any, user, match, not, startswith, endswith, links, invites, images, mentions, embeds, bots, humans, text, or after a message ID/link. Prefix examples: `!purge user @member 100`, `!purge links 1000`. Recent messages are bulk-deleted in batches of at most 100; messages at least 14 days old are deleted individually.
- Clear/purge success cards and lock/unlock confirmations disappear automatically after five seconds.
- `/leaderboard`: chat-message totals or voice time for the day, week, month, or year. Statistics begin recording after the updated bot starts; older activity is not backfilled.
- `/remindme time reminder`: persistent reminders, e.g. `!remindme 2h check the room` or `1d2h`. Units: s, m, h, d, w, mo, y.
- `/afk [reason]`: sets an AFK status, clears it on the user's next message, and informs others when they mention someone who is AFK.

Community statistics, AFK status, and reminders are stored separately in `data/community.json`. Voice time is accumulated from voice-state events while the bot is online.

## Checks

```bash
npm ci
npm run check
npm test
```

The test suite uses local mocks and does not require a real Discord token.

## Production notes

- Store secrets in the host's secret manager.
- Use persistent storage for `BOT_DATA_DIR`.
- Verify `/health` after deployment.
- Confirm command permissions and role hierarchy in a private test channel.
- GitHub Actions success confirms CI only; production readiness requires a separate live health check.

## Performance telemetry

The authenticated `GET /api/state` response includes an aggregated `performance` object:

- `gatewayPingMs`: Discord WebSocket ping, or `null` while unavailable.
- `timings`: count, average, approximate p95, and maximum for command, interaction acknowledgement/total, Fleet request, storage load/write, and tracker poll durations.
- `eventLoop`: mean, p95, and maximum event-loop delay since process start.
- `process`: uptime, RSS/heap/external memory, and cumulative CPU time.
- `counters`: aggregate command, acknowledgement, Fleet, storage, and tracker errors/timeouts.

Metrics use a fixed allowlist of names and do not contain user IDs, message contents, tokens, authorization headers, or raw interaction payloads. Gateway ping, command execution time, acknowledgement time, and Fleet request time are separate measurements. The dashboard displays the actual WebSocket ping and observed P95 command/Fleet/event-loop values; unavailable measurements display `—` and are never replaced with demo numbers. Legacy persisted `botLatencyMs` values are ignored.


### Delegated bot owner

SK Moderator supports a bot-only delegated owner identity that does not change Discord's actual guild owner. Set `SK_BOT_OWNER_GUILD_IDS` and `SK_BOT_OWNER_USERNAMES` for the target guild. At startup, the bot resolves exactly one matching guild member and pins that account's immutable Discord Snowflake in `BOT_DATA_DIR/bot-owner-bindings.json`. Future authorization uses the pinned ID, not the mutable username. Optional `SK_BOT_OWNER_IDS` entries are explicit Snowflake overrides. The delegated identity may use owner-only SK Moderator controls, while the actual Discord server owner remains protected as a moderation target and the bot's own Discord permissions and role hierarchy are still enforced.
