# SK AI Assistant Architecture

## Scope

SK AI is an optional module isolated under src/ai/. It is disabled unless SK_AI_ENABLED=true. Existing moderation commands do not depend on the AI module and continue to work when AI is disabled or unavailable.

## Runtime flow

1. Discord mention or /ai enters the assistant adapter; real guild ownership is checked using `guild.ownerId`.
2. The adapter loads guild/channel/requester-scoped conversation context, applies ordinary-user rate limits, and preserves the verified owner exemption.
3. Deterministic routing recognizes clear role-targeted DM campaign requests before provider selection. Hard turns use optional Claude Sonnet 5.5 when configured and under its spend cap; simple turns use Groq, then Cloudflare Workers AI as fallback.
4. The model can request only the tools declared in `tools.mjs`; up to five tool rounds preserve assistant tool calls and tool results before a final summary.
5. The application validates every tool name, argument, current Discord entity, guild boundary, and server-side authorization. Model claims never grant privileges.
6. Consequential writes from every actor, including the owner, receive a requester-bound confirmation by default. Only the verified owner may explicitly enable per-guild auto-confirm; bot permissions, Discord role hierarchy, Fleet permissions and audit logging remain enforced.
7. Confirmation actions are revalidated immediately before execution. Campaign sends have their own transactional idempotency reservation, audience cooldown, bounded concurrency, rate-limit handling, and aggregate outcome verification.
8. SQLite audit records capture campaign metadata and aggregate counts without storing message bodies or member profiles.

## Storage

SQLite is stored at BOT_DATA_DIR/sk-ai.sqlite. The existing Railway service mounts its existing persistent volume at /app/data and BOT_DATA_DIR is already /app/data. No new Railway service or volume is created.

Tables:
- ai_guild_settings: server-level instructions only.
- ai_confirmation_settings: per-guild owner auto-confirm preference (OFF by default).
- ai_search_documents + ai_search_documents_fts: derived local full-text index over approved memory, server rules, cached Fleet room summaries, and metadata for channels the requesting user can currently view. Existing memory/rules remain the source of truth; FTS rows are rebuildable.
- ai_server_memory: up to 100 server-wide facts per guild, with no member-profile fields.
- ai_usage: provider quota counters.
- ai_audit: administrative action audit records, retained for 30 days.
- ai_dm_campaigns: idempotency reservations, role scope, actor, activity-source label, status, aggregate sent/skipped/failed counts, retained for 30 days. No DM bodies or per-member delivery rows are stored.

Conversation context is persisted for a bounded 30-minute TTL and is keyed by guild, channel, and requester. Content is redacted and bounded before storage. No member profiles are created.

## Providers

- Optional Anthropic Claude Sonnet 5.5 for hard turns when `ANTHROPIC_API_KEY` is configured and the monthly spend ceiling allows it.
- Groq: primary free OpenAI-compatible chat-completions endpoint for ordinary turns.
- Cloudflare Workers AI: free fallback OpenAI-compatible endpoint using gpt-oss-20b.
- Tavily: primary basic web search.
- Exa: fallback Lite web search.
- Jina Reader: public HTTPS page extraction.

Provider details and limits are documented in SK_AI_PROVIDERS.md.
