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

## PROF reliability and mathematical controls

The AI request path now shares a bounded engineering layer in `src/ai/engineering.mjs`. These controls are deliberately in-process and do not replace the existing SQLite quota reservations, Discord permission checks, requester-bound confirmations, or Fleet idempotency keys.

### Adaptive provider routing

For each configured provider, the router first checks hard eligibility: configured credentials and model identifiers, explicit per-turn exclusions, local request-token capacity, existing persisted provider quotas, and circuit-breaker state. Ineligible providers are excluded before scoring.

Eligible ordinary-turn providers are ranked with:

`score = wA × availability + wR × recentSuccess + wL × latencyScore + wQ × quotaEfficiency`

where the default weights are 0.30, 0.35, 0.20, and 0.15 (sum = 1). Availability is successes / observed attempts; recent success and latency use EWMA with alpha 0.25; latency score is `1 - clamp(EWMA_latency / latency_target, 0, 1)`; quota efficiency combines remaining daily headroom and a provider cost-efficiency factor. Stable input order breaks exact ties, so Groq remains the initial primary until observations justify a change. Hard-turn Anthropic preference is preserved and does not compete with the free-provider ranking.

Provider calls retain the existing bounded retry policy, jitter, and Retry-After handling. A separate token bucket (default capacity 4; refill 2 requests/second) bounds each provider's outbound attempt rate. Reservations are rolled back before outbound quota is consumed; after the request starts, they are committed conservatively because the remote service may have processed a request whose response was lost.

Each provider has a `CLOSED → OPEN → HALF_OPEN` circuit. Repeated transient failures open it; cooldown grows exponentially and is capped. Only one recovery probe is admitted while half-open. A successful probe closes the circuit and clears its failure streak. Authentication and clearly unsupported model failures are hard-ineligible for the current process; ordinary request-schema 400 responses are diagnosed but are not automatically treated as permanent model failures. A process restart reloads configuration and starts fresh health observations.

### Reliability observations and anomaly detection

Provider observations are bounded to a 512-sample latency ring and a 24-key HTTP/category distribution per provider. Health snapshots expose request/success/failure counts, availability, error rate, success/latency EWMAs, P50/P95/P99, status distribution, circuit state, and bounded incidents. Incident aggregation retains at most 100 fingerprints with subsystem/provider, first/last timestamps, occurrence count, severity, and recovery status. MTTR is the mean observed duration from circuit opening to a successful recovery probe.

The robust detector uses a rolling median and MAD:

`robustZ = 0.6745 × (sample - median) / MAD`

A zero MAD uses a non-zero scale floor; an alert requires both an outlier threshold and a material EWMA trend delta, reducing false positives on flat baselines and ordinary noise. The current production integration feeds provider latency observations; it is not a general CPU, heap, or all-subsystem anomaly collector.

### Request admission

The assistant now uses a two-level weighted sliding-window counter: five requests per member per rolling minute (existing policy) and a configurable per-guild cap (default 120/minute). Each reservation is taken synchronously from both counters; if the guild reservation fails, the member reservation is rolled back before either is committed. State is bounded to 2,000 member keys and 1,000 guild keys. Owner exemption and all existing access gates remain unchanged.

### Complexity and bounds

| Primitive | Time complexity | Space bound |
|---|---:|---:|
| EWMA update | O(1) | O(1) |
| Token bucket reserve/commit/rollback | O(1) | O(P), bounded pending reservations |
| Sliding-window update | O(1) average; O(K) worst-case LRU eviction | O(K + P) |
| Provider ranking | O(N log N) | O(N) |
| Latency percentile snapshot | O(W log W) | O(W) per provider |
| Robust median/MAD sample | O(W log W) | O(W) |
| Incident fingerprint update | O(1) average | At most 100 incidents |

Here K is the configured number of counter keys, P is the pending-reservation cap, W is the bounded sample window, and N is the configured provider count (at most three). No unbounded request or latency arrays are introduced.

### Configuration

The provider score weights and thresholds can be set with `SK_AI_PROVIDER_WEIGHT_*`, `SK_AI_PROVIDER_LATENCY_TARGET_MS`, `SK_AI_PROVIDER_CIRCUIT_*`, and `SK_AI_PROVIDER_BUCKET_*`. Weight sets that are negative, non-finite, or do not sum to one are replaced by the safe defaults. `SK_AI_GUILD_REQUEST_LIMIT` controls the guild-level minute cap. Example values are documented in `.env.example`.

### Scope and verification boundary

The existing quota database, authorization, moderation, campaign, tracking, Fleet, dashboard, self-repair, and localization paths were left in place; this change does not claim a full rewrite of every subsystem. Health observations and sliding-window request counters are process-local and reset on restart; persisted provider quotas and application state remain in SQLite. Unit tests use deterministic clocks and mocked providers. They do not establish live Groq/Cloudflare/Anthropic availability, real provider authentication, real Discord behavior, or production reliability.

## Tool outcome telemetry

Each AI tool execution records one outcome and its elapsed time in a 512-entry rolling ring. The administrator-only health snapshot exposes window success/failure counts, error rate, and P50/P95/P99 execution latency. Recording is O(1); snapshot calculation is O(W log W) for the bounded window W. This is deliberately scoped to AI tool execution; it is not represented as a complete metric for every Discord command or every external subsystem.
