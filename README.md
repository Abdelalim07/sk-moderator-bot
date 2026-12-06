# SK Moderator cloud-ready build

This project contains a token-free preview dashboard and an optional Discord Gateway moderation bot for the SK server. The preview starts without `DISCORD_TOKEN`, shows simulated SK rooms and trackers, and keeps configuration writes protected. When a real token is supplied at runtime, the bot connects, sets its presence to `SK • !help`, and uses Discord embeds for moderation, punishment DMs, trackers, new-game alerts, and audit events.

## Run and validate

```bash
npm install
npm run check
npm run test:failover
npm run dev
```

The HTTP surface includes `GET /health`, `GET /api/state`, `GET /api/guilds`, `GET /api/failover/status`, protected `PATCH /api/guilds/:id/config`, and protected `POST /api/failover`. Without credentials, `/api/state` is read-only preview data. Use `DASHBOARD_TOKEN` or `STATUS_TOKEN` as a Bearer token for API access; alternatively configure Discord OAuth2 and sign in with an account that has Manage Server or Administrator permissions in the target guild.

## Configure later

Copy `.env.example` to the deployment environment and add values there, never in source files. At minimum, add `DISCORD_TOKEN`. For the optional dashboard login add `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and an exact `DISCORD_REDIRECT_URI`. Set `BOT_DATA_DIR` to durable storage in a real host. The SK polling endpoint can be overridden with `SK_SERVERLIST_URL` and `SK_POLL_MS`.

The Discord application needs the Gateway intents used by the runtime (`Guilds`, `GuildMembers`, `GuildMessages`, `MessageContent`, and `GuildPresences`) and normal moderation permissions in the target server. The dashboard lets an authorized operator select a guild, set the prefix, moderator roles, custom aliases, per-command role/channel rules, auto-delete, punishment DMs, log destinations, and new-game alerts.

## Container and failover preparation

`Dockerfile` is ready for a free container host that supports a Node listener on port 3000. The active/standby contract is represented by `HOST_ID`, `NODE_PRIORITY`, `FAILOVER_ROLE`, `STANDBY_HOST`, and `FAILOVER_LEASE_MS`; `/health` and `/api/failover/status` expose the state. The offline failover test verifies priority election and lease expiry. A real two-host deployment still needs a shared lease/heartbeat store (Redis, a provider-native lock, or an equivalent free service) before arming `FAILOVER_ALLOW_SHUTDOWN=true`; the preview intentionally does not claim live HA.

Keep real tokens, OAuth secrets, Redis credentials, and host credentials out of Git and the dashboard bundle.
