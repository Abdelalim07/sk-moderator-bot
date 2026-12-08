# SK AI Assistant Architecture

## Scope

SK AI is an optional module isolated under src/ai/. It is disabled unless SK_AI_ENABLED=true. Existing moderation commands do not depend on the AI module and continue to work when AI is disabled or unavailable.

## Runtime flow

1. Discord mention or /ai enters the assistant adapter.
2. The adapter applies a per-user in-memory rate limit and builds a short-lived conversation context.
3. The provider router calls Groq first and Cloudflare Workers AI only as fallback.
4. The model can request only the tools declared in tools.mjs.
5. The application validates every tool name, argument, Discord permission, guild boundary, and role hierarchy.
6. Read-only tools return data. Write tools create a pending proposal and a confirmation button.
7. The original requester confirms within 120 seconds. The action is revalidated immediately before execution.
8. The SQLite audit table records proposals and final outcomes.

## Storage

SQLite is stored at BOT_DATA_DIR/sk-ai.sqlite. The existing Railway service mounts its existing persistent volume at /app/data and BOT_DATA_DIR is already /app/data. No new Railway service or volume is created.

Tables:
- ai_guild_settings: server-level instructions only.
- ai_server_memory: up to 100 server-wide facts per guild, with no member-profile fields.
- ai_usage: provider quota counters.
- ai_audit: administrative action audit records, retained for 30 days.

Conversation context is held in process memory for at most 10 minutes and is keyed by guild, channel, and requester. It is not persisted. No member profiles are created.

## Providers

- Groq: primary OpenAI-compatible chat-completions endpoint.
- Cloudflare Workers AI: fallback OpenAI-compatible endpoint using gpt-oss-20b.
- Tavily: primary basic web search.
- Exa: fallback Lite web search.
- Jina Reader: public HTTPS page extraction.

Provider details and limits are documented in SK_AI_PROVIDERS.md.
