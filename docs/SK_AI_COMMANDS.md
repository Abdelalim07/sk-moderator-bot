# SK AI Discord Commands

Commands are registered only when SK_AI_ENABLED=true.

## /ai

Ask a question or request a task in natural language. Replies are ephemeral for slash commands.

## Mention

Mention the bot in a guild message, then write the question. The assistant ignores ordinary messages that do not mention the bot.

## /ai-settings

Administrator-only. Replaces the current server's AI instructions with the supplied text. The instructions are stored in the SQLite settings table on the existing persistent volume.

## Initial tool allowlist

Read-only:
- get_server_overview
- search_web
- read_webpage
- recall_server_memory

Write actions are authorized server-side. Supported owner actions execute immediately; other administrator requests retain the requester-bound confirmation button:
- remember_server_fact / forget_server_fact
- create_text_channel and other registered channel/role administration tools
- send_channel_message
- send_direct_message (one explicitly named member)
- send_role_dm_campaign (bounded DM to members of one or more exact role names, OR logic)
- manage_member_role and registered moderation/Fleet operations

A role campaign excludes bots, deduplicates users, optionally filters by the configured activity source, adds only each recipient's own mention, caps recipients, and enforces a campaign cooldown/idempotency key. Defaults are a 500-recipient ceiling and a 10-minute audience cooldown (`SK_AI_DM_CAMPAIGN_MAX_RECIPIENTS`, `SK_AI_DM_CAMPAIGN_COOLDOWN_MS`). It does not provide arbitrary server-wide or unbounded messaging, mass mentions, arbitrary HTTP, shell, filesystem, or raw database-query tools.
