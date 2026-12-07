# SK Moderator Bot

A single-host Discord moderation bot and dashboard for the SK server.

## Features

- Discord moderation commands with embed responses.
- Online presence configured as `SK • !help`.
- Ban, unban, kick, mute, unmute, warn, warnings, remove-warning, clear, lock, unlock, slowmode, nickname, role add/remove, and voice move commands.
- English and Arabic aliases where configured.
- Per-command moderator-role and channel rules shared by Prefix and Slash execution.
- Strict target-role hierarchy checks, explicit Discord API error messages, and DM delivery status in action logs.
- OAuth dashboard state is scoped to servers the signed-in user can manage; STATUS_TOKEN is read-only.
- Validated dashboard config updates and atomic local JSON state writes.
- Native Node test suite: `npm test`.
- Automatic command-trigger deletion and optional punishment DMs.
- Configurable audit-log channels, avatar snapshots, SK-serverlist tracking, player trackers, and new-game alerts.
- Local dashboard with token-protected APIs and optional Discord OAuth2 login.
- Local JSON persistence through `BOT_DATA_DIR`.
- Guild Slash Commands registered automatically when the bot becomes ready.
- Branded SK embeds using deep black for normal responses and crimson red for errors and punishment actions.
- Server prefix control and new-game detection controls through both Prefix and Slash Commands.
- Per-command aliases can be added or removed with `/alias` or the matching Prefix command.

This build intentionally runs as one normal host. Redis, Upstash, active/standby failover, and shared lease coordination are not used.

## Requirements

- Node.js 20.6 or newer.
- A Discord application and bot token.
- A host that can keep a Node.js process running.

## Install and run locally

```powershell
npm ci
npm run check
$env:DISCORD_TOKEN = "your-discord-bot-token"
$env:BOT_DATA_DIR = "$PWD\data"
node server.mjs
```

If you use an untracked `.env` file, start with Node's env-file option:

```powershell
node --env-file=".env" server.mjs
```

The dashboard listens on `http://localhost:3000` by default. Keep the terminal open while the bot is running.

## Slash Commands

When the bot connects, it registers these commands directly in every guild it can see, so they normally appear immediately in Discord:

```text
/help /ban /unban /kick /mute /unmute /warn /warnings /removewarn
/clear /lock /unlock /slowmode /nick /role /move /track /tracklist
/newgamedetect /prefix
/alias
```

Guild registration is used instead of global registration so updates are available without waiting for Discord's global command propagation. The bot needs the `applications.commands` scope in its invite in addition to the `bot` scope. Existing moderation-role, channel, and enabled/disabled command rules also apply to Slash Commands.

Prefix examples:

```text
!prefix ?
?help
?newgamedetect on
?alias ban حظر-جديد add
?alias ban حظر-جديد remove
```

The same action is available as:

```text
/alias command:ban alias:حظر-جديد action:Add
/alias command:ban alias:حظر-جديد action:Remove
```

`/help` and `!help` now use a structured command-center embed with separate sections for moderation, channel/member tools, SK tools, and server settings.

## Environment variables

Copy `.env.example` to the deployment environment. Never commit `.env` or real secrets.

Required for Discord:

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

OAuth2 dashboard login is optional:

```env
DISCORD_CLIENT_ID=your-client-id
DISCORD_CLIENT_SECRET=your-client-secret
DISCORD_REDIRECT_URI=https://your-domain.example/auth/discord/callback
```

## Discord configuration

Enable the required gateway intents in the Developer Portal:

- Guilds
- Guild Members
- Guild Messages
- Message Content
- Guild Presences

Invite the bot with only the permissions needed for the configured commands, including View Channels, Send Messages, Embed Links, Read Message History, Manage Messages, Manage Channels, Manage Roles, Kick Members, Ban Members, Moderate Members, Move Members, and View Audit Log. Put the bot role above members it must moderate.

## Health and dashboard endpoints

```text
GET /health
GET /api/state
GET /api/guilds
PATCH /api/guilds/:id/config
```

`/health` confirms that the HTTP process is running and reports the Discord bot status. The bot should report `ready` after a successful Gateway login.

Protected dashboard writes require `DASHBOARD_TOKEN` or a valid Discord OAuth2 session.

## Docker

```bash
docker build -t sk-moderator .
docker run -d --name sk-moderator --restart unless-stopped \
  -p 3000:3000 \
  -e PORT=3000 \
  -e DISCORD_TOKEN="your-discord-bot-token" \
  -e DASHBOARD_TOKEN="your-dashboard-token" \
  -e STATUS_TOKEN="your-status-token" \
  -e BOT_DATA_DIR=/app/data \
  -v sk-moderator-data:/app/data \
  sk-moderator
```

Use a persistent volume for `BOT_DATA_DIR` so warnings, settings, snapshots, and tracker state survive restarts.

## Production checklist

- Keep the Discord token and OAuth secrets in the host secret manager.
- Use HTTPS before enabling OAuth2.
- Configure automatic restart such as Docker `--restart unless-stopped` or the host's restart policy.
- Use persistent storage for `BOT_DATA_DIR`.
- Verify `/health` after deployment.
- Test moderation commands in a private test channel.
- Confirm bot permissions and role hierarchy.
- Keep the GitHub repository private and never commit `.env`, runtime data, or `node_modules`.
