# SK Moderator outcomes

## Cloud preview and runtime shell

- Serve a functional dark dashboard on port 3000 with health, telemetry, command configuration, log configuration, tracker data, and embed previews.
- Start the Discord Gateway only when `DISCORD_TOKEN` exists; otherwise keep the dashboard fully previewable and show a clear token-required state.
- Keep Discord, Redis, OAuth, and host credentials in environment variables only.

## Moderation behavior

- Support ban, unban, kick, timeout/mute, unmute, warn, warnings, removewarn, clear, lock, unlock, slowmode, nick, role add/remove, and voice move.
- Support English and Arabic aliases plus customizable per-command aliases.
- Enforce per-command enabled state, allowed/ignored roles, allowed/ignored channels, command-trigger auto-delete, and punishment DMs.

## Logging and tracking

- Record moderation, message, member, server, and avatar events with a configurable channel map.
- Preserve old and new avatar files when avatar changes are detected.
- Poll `https://sk-serverlist.pages.dev/` with deduplication, tracker counters, forever mode, and new-game alerts.

## Control panel and OAuth

- Provide a protected Bearer-token API and optional Discord OAuth2 login/callback using environment-only OAuth credentials.
- Provide dashboard controls for prefix, mod roles, aliases, command rules, log channels, DM policy, tracker status, new-game detection, and embed preview.

## Failover readiness

- Keep the existing failover supervisor contract and provide status/failover endpoints.
- Verify JavaScript syntax, dashboard HTTP readiness, and the offline failover simulation.
