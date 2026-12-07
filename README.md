# SK Moderator — cloud dashboard and multi-host runtime

SK Moderator is a Node.js 22 / discord.js 14 application with a web control panel and an optional Discord Gateway client.

- With no `DISCORD_TOKEN`, the dashboard runs in preview mode and does not connect to Discord.
- With `DISCORD_TOKEN` but no shared Redis credentials, the Gateway stays disabled with status `redis-required`.
- When both are configured, the host must acquire the shared Redis lease before it logs in to Discord. Other hosts remain in standby and do not create a second Gateway session.

## Validate and run locally

```bash
npm ci
npm run check
npm run test:failover
npm run dev
```

The service listens on `PORT` (default `3000`). Use `GET /health` as the platform health check. Dashboard API routes include `GET /api/state`, `GET /api/guilds`, `GET /api/failover/status`, protected `PATCH /api/guilds/:id/config`, and protected `POST /api/failover`.

## Required environment variables

Set secrets in each provider's secret/environment settings, never in Git:

| Variable | Purpose |
| --- | --- |
| `DISCORD_TOKEN` | Same newly rotated bot token on every host |
| `REDIS_REST_URL` | Upstash Redis REST endpoint shared by all hosts |
| `REDIS_REST_TOKEN` | Upstash Redis REST token shared by all hosts |
| `DASHBOARD_TOKEN` | Secret Bearer token for dashboard/API access |
| `HOST_ID` | Unique name for each host |
| `NODE_PRIORITY` | Lower number wins the preferred election |
| `BOT_DATA_DIR` | Local data/cache folder; use a persistent mount where available |

Recommended failover settings:

```env
FAILOVER_LEASE_KEY=sk-moderator:gateway:leader:v1
FAILOVER_STATE_KEY=sk-moderator:state:v1
FAILOVER_LEASE_MS=45000
FAILOVER_HEARTBEAT_MS=15000
FAILOVER_POLL_MS=25000
```

All hosts must use exactly the same `DISCORD_TOKEN`, `REDIS_REST_URL`, `REDIS_REST_TOKEN`, `FAILOVER_LEASE_KEY`, and `FAILOVER_STATE_KEY`. Each host must use a different `HOST_ID` and `NODE_PRIORITY`.

Suggested order:

| Provider | HOST_ID | NODE_PRIORITY |
| --- | --- | ---: |
| Railway | `railway-primary` | 1 |
| Northflank | `northflank-standby` | 2 |
| Oracle Cloud Always Free VM | `oracle-standby` | 3 |

Only the host holding the Redis lease creates a Discord client. It renews the lease periodically; when renewal fails, it destroys its Discord client and returns to standby. A standby polls Redis and acquires the lease after it becomes free. `POST /api/failover` asks the active host to release the lease for a planned handoff. `GET /api/failover/status` and `/health` expose the current host state.

## Free-tier limits and reliability

The lease settings above use approximately 380,160 Redis commands per 30-day month for three hosts (one leader heartbeat every 15 seconds and two standby checks every 25 seconds), before ordinary dashboard/state traffic. Upstash's Free plan currently includes 500,000 commands per month, 250 MB of data, and 10 GB of bandwidth. If the command quota is exhausted, Redis requests are rejected; the bot deliberately fails closed rather than allowing multiple hosts to log in. Do not add a payment method to an Upstash account intended to remain on its Free tier: Upstash says adding one upgrades free databases to Pay-as-You-Go.

This is an active/standby failover mechanism, not zero-downtime failover. With a 45-second lease and 25-second standby poll, takeover may take up to about 70 seconds after the last successful lease renewal. The shared Redis service remains a dependency and a single point of failure on its Free tier; for stronger production availability use a highly available coordination store and test the real provider failure path. Each free host provider can also suspend, sleep, or change its quotas, so verify its current terms before relying on it.

## Discord setup

Enable the required Gateway intents in the Discord Developer Portal: Guilds, Guild Members, Guild Messages, Message Content, and Guild Presences. Grant only the moderation permissions needed in the target server. For the optional dashboard Discord OAuth login, set `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and an exact `DISCORD_REDIRECT_URI`.

The control panel includes command configuration, aliases, moderator roles, logging, punishment DMs, tracking, and new-game alerts. The SK serverlist tracker reads `SK_SERVERLIST_URL` (default `https://sk-serverlist.pages.dev/`) and polls every `SK_POLL_MS` milliseconds.

Never commit real Discord tokens, OAuth secrets, Redis credentials, or hosting-provider credentials.
