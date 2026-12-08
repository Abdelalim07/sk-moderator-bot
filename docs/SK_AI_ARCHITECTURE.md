# SK AI Assistant Architecture

## Scope

SK AI is an optional module isolated under src/ai/. It is disabled unless SK_AI_ENABLED=true. Existing moderation commands do not depend on the AI module and continue to work when AI is disabled or unavailable.

## Runtime flow

1. Discord mention or /ai enters the assistant adapter; real guild ownership is checked using `guild.ownerId`.
2. The adapter loads guild/channel/requester-scoped conversation context, applies ordinary-user rate limits, and preserves the verified owner exemption.
3. Deterministic routing recognizes clear role-targeted DM campaign requests before provider selection; other requests use Groq first and Cloudflare Workers AI as fallback.
4. The model can request only the tools declared in `tools.mjs`; up to five tool rounds preserve assistant tool calls and tool results before a final summary.
5. The application validates every tool name, argument, current Discord entity, guild boundary, and server-side authorization. Model claims never grant privileges.
6. Supported verified-owner writes execute immediately. Other administrators receive a requester-bound confirmation proposal; read-only tools return data.
7. Confirmation actions are revalidated immediately before execution. Campaign sends have their own transactional idempotency reservation, audience cooldown, bounded concurrency, rate-limit handling, and aggregate outcome verification.
8. SQLite audit records capture campaign metadata and aggregate counts without storing message bodies or member profiles.

## Storage

SQLite is stored at BOT_DATA_DIR/sk-ai.sqlite. The existing Railway service mounts its existing persistent volume at /app/data and BOT_DATA_DIR is already /app/data. No new Railway service or volume is created.

Tables:
- ai_guild_settings: server-level instructions only.
- ai_server_memory: up to 100 server-wide facts per guild, with no member-profile fields.
- ai_usage: provider quota counters.
- ai_audit: administrative action audit records, retained for 30 days.
- ai_dm_campaigns: idempotency reservations, role scope, actor, activity-source label, status, aggregate sent/skipped/failed counts, retained for 30 days. No DM bodies or per-member delivery rows are stored.

Conversation context is persisted for a bounded 30-minute TTL and is keyed by guild, channel, and requester. Content is redacted and bounded before storage. No member profiles are created.

## Providers

- Groq: primary OpenAI-compatible chat-completions endpoint.
- Cloudflare Workers AI: fallback OpenAI-compatible endpoint using gpt-oss-20b.
- Tavily: primary basic web search.
- Exa: fallback Lite web search.
- Jina Reader: public HTTPS page extraction.

Provider details and limits are documented in SK_AI_PROVIDERS.md.
