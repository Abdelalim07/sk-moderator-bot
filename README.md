# SK Moderator

A premium single-host Discord moderation bot and operations dashboard for Shadow Kings.

## Core capabilities

- Discord.js v14 moderation commands with shared Prefix and Slash execution.
- DND presence with the activity text "Dev by Abdelalim".
- Moderator-role policy and a separate Administrator Roles policy for announcements.
- Interactive Help Command Center with six category views.
- Prefix-free custom aliases, for example adding `Cls` to `clear` allows `Cls 20`.
- Player tracking with selectable Channel, DM, or Both notifications.
- Retry-aware tracker delivery with per-destination delivery state and join-session deduplication.
- SK Serverlist room metadata, direct room links where available, and honest observed-duration fallback.
- Administrator-only `announce` / `broadcast` with opt-in mass mentions.
- Configurable audit-log channels, warnings, avatar snapshots, and new-game alerts.
- OAuth dashboard state scoped to servers the signed-in user can manage; STATUS_TOKEN is read-only.
- Atomic local JSON persistence through `BOT_DATA_DIR`.

This project intentionally remains a **single-host deployment**. Redis, Upstash, and distributed failover are not used.

## Requirements

- Node.js 20.6 or newer.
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

### SK tracking

`/track`, `/tracklist`, `/newgamedetect`.

Prefix examples:

```text
!track "PlayerName" forever dm
!track "PlayerName" 3 channel #game-alerts
!track "PlayerName" forever both #game-alerts
!tracklist
```

For backwards compatibility, omitting the destination keeps the previous dual-delivery behavior and uses the current channel for channel notifications. Tracker DMs are sent to the person who created the tracker. Finite notification counts are consumed only after every selected destination succeeds.

Room start timestamps are used only when present in the serverlist response. Otherwise, the embed reports "Observed by SK for" based on the bot's first persisted observation of that room; this is not represented as the real game duration.

### Aliases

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

`/help` and `!help` open a six-category interactive command menu. Only the user who opened the menu can change its category.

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

The bot needs the permissions appropriate to enabled commands, including View Channels, Send Messages, Embed Links, Read Message History, Manage Messages, Manage Channels, Manage Roles, Kick Members, Ban Members, Moderate Members, Move Members, and View Audit Log. The bot role must be above members it moderates.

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
