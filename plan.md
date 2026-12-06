# SK Moderator cloud-ready build plan

## Implementation

Build a single Node.js service that serves the control panel and can optionally start the Discord Gateway bot when `DISCORD_TOKEN` is present. Keep the bot runtime modular under `discord-bot/`, use JSON persistence for the free preview, and use environment-only secrets. The existing Windows project remains the authoritative local copy until the computer reconnects; this cloud project is a clean, previewable mirror of the bot/dashboard layer.

The bot layer covers moderation commands, English/Arabic aliases, command rules, punishment DMs, audit/avatar logs, SK-serverlist tracking, and presence/status updates. The dashboard exposes a dark control panel with health cards, command-rule editing, log channel settings, tracker views, embed previews, and OAuth2 login routes when OAuth environment variables are configured.

## Design

- **Style candidates:** Discord control-room (0.06), Swiss telemetry console (0.04), esports command deck (0.08).
- **Chosen movement:** Swiss telemetry console with Discord-native color accents.
- **Core principles:** high signal-to-noise, visible system health, safe defaults, and fast moderator actions.
- **Color philosophy:** obsidian surfaces reduce fatigue; blurple marks user-controlled actions; emerald/amber/red communicate state without decorative noise.
- **Layout paradigm:** a left rail for system scope and a wide command canvas with stacked telemetry bands rather than a centered marketing grid.
- **Signature elements:** thin telemetry dividers, command badges, and embed-preview cards that resemble Discord messages.
- **Interaction philosophy:** every setting change is explicit, reversible, and reflected in the preview state.
- **Animation:** short 160–220ms fades for status updates and panel transitions; no looping decoration.
- **Typography:** system UI for labels and headings, tabular monospace for health and event metrics.
- **Brand essence:** a calm, operator-first moderation cockpit for SK server staff; precise, protective, ready.
- **Brand voice:** direct and operational. Example: “Gateway ready for your token.” / “This rule blocks before Discord sees the command.”
- **Wordmark:** SK shield mark paired with a slashed command prompt motif.
- **Signature color:** `#8B93FF`.

## Project structure

- `server.mjs`: HTTP server, dashboard API, optional bot bootstrap, health routes.
- `discord-bot/`: Discord command and event modules.
- `public/`: previewable dashboard UI and route manifest.
- `failover/`: portable supervisor, Worker router, and chaos test.
- `.env.example`: secret names only.
