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

Write actions, all administrator-only and confirmation-gated:
- remember_server_fact
- forget_server_fact
- create_text_channel
- send_channel_message
- manage_member_role

No ban, kick, timeout, mass-mention, arbitrary HTTP, shell, file-system, or database-query tool is exposed to the model.
