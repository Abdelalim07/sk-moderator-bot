# SK AI Discord Commands

Commands are registered only when SK_AI_ENABLED=true.

## /ai

Ask a question or request a task in natural language. Replies are ephemeral for slash commands.

## Mention

In the configured #ai-chat channel (ID 1579967386025468025 by default), automatic replies are OFF by default for everyone, including the server owner. Mention the bot to start a conversation. Prefix commands are passed through to the normal bot command handler and are not treated as chat prompts. The actual Discord server owner can explicitly opt all members into unprompted replies with "turn public chat on" (while mentioning the bot); "turn public chat off" restores mention-required behavior for everyone. This setting is persisted in SQLite.

## /ai-settings

Administrator-only. Replaces the current server's AI instructions with the supplied text. The instructions are stored in the SQLite settings table on the existing persistent volume.

## Memory, search, and learning

- Conversation context is isolated by guild, channel, and user; at most 16 messages are retained with a 30-minute inactivity window.
- The shared SQLite memory accepts up to 100 approved, non-sensitive server facts. Memory writes/deletions need administrator authorization and confirmation by default; the actual owner can explicitly enable per-guild auto-confirm.
- `search_server_knowledge` uses local SQLite FTS5 over approved memory, server instructions, cached Fleet summaries, and only channel metadata the requester can currently view. Server instructions and Fleet snapshots are administrator-only search scopes.
- The assistant can consult public web sources when asked. It does not retrain model weights or automatically turn members' raw messages into shared knowledge.

## Tool capabilities

Read-only:
- get_server_overview
- search_web / read_webpage
- recall_server_memory / search_server_knowledge
- get_fleet_rooms and other explicitly authorized read tools

Write actions are authorized server-side. All consequential writes require the requester-bound confirmation by default. Only the verified guild owner can enable per-guild auto-confirm; it defaults OFF and never bypasses Discord/Fleet permission checks. Code PR creation/rollback always remains confirmation-gated:
- remember_server_fact / forget_server_fact
- create_text_channel / create_channel / manage_channel / delete_channel / delete_text_channel
- create_role / edit_role / delete_role
- send_channel_message
- send_direct_message (one explicitly named member)
- send_role_dm_campaign (bounded DM to members of one or more exact role names, OR logic)
- manage_member_role and registered moderation/Fleet operations
- create_code_change_pr / rollback_code_change_pr (owner only; review PRs target `feat/ai-agent-v2`)
- The bot only opens the PR. Review its diff and CI on GitHub, then merge manually when ready; the bot never merges or deploys.

A role campaign excludes bots, deduplicates users, optionally filters by the configured activity source, adds only each recipient's own mention, caps recipients, and enforces a campaign cooldown/idempotency key. Defaults are a 500-recipient ceiling and a 10-minute audience cooldown (`SK_AI_DM_CAMPAIGN_MAX_RECIPIENTS`, `SK_AI_DM_CAMPAIGN_COOLDOWN_MS`). It does not provide arbitrary server-wide or unbounded messaging, mass mentions, arbitrary HTTP, shell, filesystem, or raw database-query tools.
