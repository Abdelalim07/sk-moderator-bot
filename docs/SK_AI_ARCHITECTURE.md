# SK AI Assistant Architecture

## Scope

SK AI is an optional module isolated under src/ai/. It is disabled unless SK_AI_ENABLED=true. Existing moderation commands do not depend on the AI module and continue to work when AI is disabled or unavailable.

## Runtime flow

1. Discord mention or /ai enters the assistant adapter; real guild ownership is checked using `guild.ownerId`.
2. The adapter loads guild/channel/requester-scoped conversation context, applies ordinary-user rate limits, and preserves the verified owner exemption.
3. Deterministic routing recognizes clear role-targeted DM campaign requests before provider selection. Free-first provider health ranking chooses Groq GPT-OSS-20B or Cloudflare Workers AI GPT-OSS-20B. Claude Sonnet 5.5 is considered only after explicit paid opt-in, a configured key, and a positive monthly cap.
4. The model returns one validated structured intent or a bounded administrative plan of up to three steps. The application resolves entities, preflights permissions, confirms the complete plan, executes sequentially, and verifies each step. There is no unrestricted native tool-call loop.
5. The application validates every tool name, argument, current Discord entity, guild boundary, and server-side authorization. Model claims never grant privileges.
6. Consequential writes from every actor, including the owner, receive a requester-bound confirmation by default. Only the verified owner may explicitly enable per-guild auto-confirm; bot permissions, Discord role hierarchy, Fleet permissions and audit logging remain enforced.
7. Confirmation actions are revalidated immediately before execution. Campaign sends have their own transactional idempotency reservation, audience cooldown, bounded concurrency, rate-limit handling, and aggregate outcome verification.
8. SQLite audit records capture campaign metadata and aggregate counts without storing message bodies or member profiles.

## Storage

The application now uses a shared SQLite database at BOT_DATA_DIR/sk-moderator.sqlite. The existing Railway service mounts its existing persistent volume at /app/data and BOT_DATA_DIR is already /app/data. The previous sk-ai.sqlite and sk-ai-repair.sqlite files are migration sources; they are read and copied transactionally into the shared database and are not deleted. state.json remains a compatibility mirror while the SQLite snapshot store is authoritative for bot state.

Tables:
- ai_guild_settings: server-level instructions only.
- ai_confirmation_settings: per-guild owner auto-confirm preference (OFF by default).
- ai_search_documents + ai_search_documents_fts: derived local full-text index over approved memory, server rules, cached Fleet room summaries, and metadata for channels the requesting user can currently view. Existing memory/rules remain the source of truth; FTS rows are rebuildable.
- ai_server_memory: up to 100 server-wide facts per guild, with no member-profile fields.
- ai_usage: provider quota counters.
- ai_provider_health: bounded provider health and circuit-breaker snapshot used to restore recovery state after restart.
- ai_quota_reservations: expiring provider TPM/window reservations shared across SQLite connections.
- ai_jobs: idempotent durable repair/recovery jobs with attempts, leases, retry times and terminal states.
- app_data_migrations: applied legacy-database migration markers.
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

## Durable state, recovery and self-repair (follow-up engineering phase)

### Shared database and migration

The canonical database is `BOT_DATA_DIR/sk-moderator.sqlite`. It is opened with SQLite WAL, foreign-key enforcement, `synchronous=FULL`, and a 10-second busy timeout. Existing `sk-ai.sqlite` and `sk-ai-repair.sqlite` files are migration inputs. Migrations are recorded in `app_data_migrations`, run transactionally, and use `INSERT OR IGNORE` so retries do not duplicate rows. Legacy source databases are deliberately retained for manual rollback/forensics; deleting them is not part of startup.

The canonical DB also owns provider health snapshots, bounded TPM reservations, durable repair jobs and app-state snapshots. The JSON `state.json` file remains a compatibility mirror while consumers are migrated. It is no longer the authoritative snapshot source after a successful SQLite commit.

### Checksummed application snapshots

`discord-bot/state-store.mjs` stores versioned snapshots in `app_state_snapshots`. Each revision contains a schema version, serialized state, SHA-256 checksum and UTC creation time. A write uses `BEGIN IMMEDIATE`, allocates the next revision and prunes history to the newest eight revisions before commit. Startup validates recent revisions in descending order and restores the newest supported snapshot whose checksum matches. A damaged newest revision is not silently treated as an empty bot state.

If SQLite snapshots are unavailable, the loader attempts the old JSON primary, backup and temporary file in that order. A corrupt primary JSON file is renamed to a timestamped `.corrupt-*` file; if a valid backup or temporary file is found, the loader recovers from it. If no valid source exists, startup fails closed rather than overwriting the only remaining evidence with defaults.

### Durable quota reservation semantics

Groq TPM uses expiring durable reservation rows keyed by provider and metric. Concurrent process connections reserve capacity inside SQLite write transactions, so they cannot independently spend the same remaining headroom. Successful usage reconciles the estimate to reported usage. A definitive provider HTTP rejection without usage releases the rolling TPM reservation so the bounded retry can proceed, while the daily request counter remains because the outbound attempt reached the endpoint. A timeout or network failure without a definitive HTTP response retains the rolling reservation until expiry: the remote provider may have processed the request even if the client did not receive the response.

Cloudflare daily Neuron admission and Anthropic monthly spend admission use atomic read/check/update transactions. Cloudflare replaces estimated Neurons with reported usage after a valid response; a definitive HTTP rejection without usage releases the local estimate. These are conservative local admission controls, not vendor-side atomic quota reservations.

### Persistent provider recovery

Provider health snapshots are written to `ai_provider_health` after state changes and restored during router construction. The bounded snapshot contains circuit state, counts, EWMAs, sampled latencies, status distribution, incident summaries and cooldown timestamps. Ephemeral HALF_OPEN probe ownership is never persisted as a live lease. On restart, an old probe is treated as abandoned; an expired OPEN circuit restores into HALF_OPEN and can issue one new controlled probe. Authentication and unsupported-model hard blocks remain ineligible until configuration/process intervention rather than being “healed” by restart.

### Durable repair jobs

`ai_jobs` is an idempotent, bounded-payload job table with explicit `queued`, `running`, `retry_wait`, `completed`, and `dead` states, max-attempt limits, availability timestamps and expiring worker leases. Claims are serialized using `BEGIN IMMEDIATE`. Expired leases can be reclaimed after a crash. Retries use capped exponential delay with jitter, and terminal jobs are marked dead after configured attempts. The current background worker is deliberately scoped to deferred Self-repair generation; this is not yet a general-purpose scheduler for every subsystem.

When configured AI providers are blocked by local quota/capacity, the repair command classifies this as a retryable capacity incident (not a code defect) and enqueues a durable repair job instead of exposing provider internals as a Self-repair exception. The response tells the owner that the request is queued, and no patch or Discord write has executed yet. A later eligible provider can generate the proposed patch and notify the owner.

### Self-repair trust boundary

Self-repair source and development PRs use `master` as their base. At baseline `793bb3e55daf0f1dd5eb7362d6540513fe28cd26`, `master` is the current integration target and `feat/ai-agent-v2` is 44 commits behind. This target was explicitly reconciled; generated repair changes still go through a separate branch and PR. Generated repair branches use the `repair/*` namespace and read source/test files from the same feature branch. The bot can prepare a patch, open a PR, wait for exact-head CI, and record that the owner reviewed it. The Discord “Mark Reviewed” action only records review; it cannot merge, deploy, restart Railway or alter production. All merge and deployment decisions remain manual owner actions. This is a deliberate safety invariant.

AI-generated code remains untrusted until it passes source-path allowlists, credential scanning, regression CI and human review. The self-repair generator still relies on the configured AI router to write a code patch; the durable queue allows it to wait until capacity returns, but it is not a fully independent code synthesis engine.

### Telemetry coverage and resource bounds

The runtime performance snapshot now reports a process boot UUID and boot timestamp, RSS/heap/external memory, CPU user/system time, interval-normalized CPU utilization, logical core count, event-loop mean/P50/P95/P99/max delay, and P50/P95/P99/max latency for approved low-cardinality operation labels. AI provider requests, AI tool execution and role-DM campaign paths record durations; existing command, interaction, Fleet, storage and tracker labels remain bounded by explicit allowlists. CPU percentage is null until a second sample exists; cumulative CPU milliseconds are never mislabeled as utilization.

These performance histograms are process-local and reset on restart. Provider health is persisted, but not every event/latency histogram is currently checkpointed. Some subsystems (for example every moderation action, every Discord gateway event and every scheduled task) do not yet emit complete RED/USE measurements. This follow-up does not claim complete whole-bot observability.

### Remaining validation boundary

Deterministic tests cover snapshot corruption fallback, migration preservation, multiple SQLite connections competing for quota reservations, circuit restoration and abandoned probes, durable job idempotence/leases/recovery, PR-only Self-repair and bounded percentile telemetry. These tests do not prove real vendor quota behavior, live provider connectivity/authentication, Discord gateway resilience, multi-host distributed locking, sustained production load or Railway recovery. Stress/soak and real-service integration remain separate required release gates.

## PROF reliability and mathematical controls

The AI request path now shares a bounded engineering layer in `src/ai/engineering.mjs`. These controls are deliberately in-process and do not replace the existing SQLite quota reservations, Discord permission checks, requester-bound confirmations, or Fleet idempotency keys.

### Adaptive provider routing

For each configured provider, the router first checks hard eligibility: configured credentials and model identifiers, explicit per-turn exclusions, local request-token capacity, existing persisted provider quotas, and circuit-breaker state. Ineligible providers are excluded before scoring.

Eligible ordinary-turn providers are ranked with:

`healthScore = wA × availability + wR × recentSuccess + wL × latencyScore + wQ × quotaEfficiency`\n\n`score = healthScore + (taskAffinity − 0.5) × 0.06`

where the default weights are 0.30, 0.35, 0.20, and 0.15 (sum = 1). Availability is successes / observed attempts; recent success and latency use EWMA with alpha 0.25; latency score is `1 - clamp(EWMA_latency / latency_target, 0, 1)`; quota efficiency combines remaining daily headroom and a provider cost-efficiency factor. Stable input order breaks exact ties, so Groq remains the initial primary until observations justify a change. The additional task-affinity adjustment is clamped to [0, 1], contributes at most ±0.03, and is neutral when no task class is supplied. Hard-turn Anthropic preference is preserved and does not compete with the free-provider ranking.

Provider calls retain the existing bounded retry policy, jitter, and Retry-After handling. A separate token bucket (default capacity 4; refill 2 requests/second) bounds each provider's outbound attempt rate. Durable quota reservations distinguish definitive HTTP rejections from ambiguous transport failures: an explicit HTTP response without usage can release the rolling TPM estimate for a bounded retry, while a timeout/network failure retains its estimate until expiry because the remote service may have processed the request.

Each provider has a `CLOSED → OPEN → HALF_OPEN` circuit. Repeated transient failures open it; cooldown grows exponentially and is capped. Only one recovery probe is admitted while half-open. A successful probe closes the circuit and clears its failure streak. Authentication and clearly unsupported model failures are hard-ineligible until configuration/process intervention; ordinary request-schema 400 responses are diagnosed but are not automatically treated as permanent model failures. The latest bounded circuit/health snapshot is stored in SQLite and restored after restart; an in-flight HALF_OPEN probe lease is deliberately discarded and reissued.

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

The existing command, authorization, moderation, campaign, tracking, Fleet, dashboard, and localization APIs were preserved rather than rewritten wholesale. Provider circuit/health summaries, quotas, repair requests, jobs and app-state snapshots persist in SQLite. The member/guild request sliding windows, runtime latency histograms and event-loop samples remain process-local and reset on restart. Unit tests use deterministic clocks and mocked providers. They do not establish live Groq/Cloudflare/Anthropic availability, real provider authentication, real Discord behavior, multi-host coordination, or production reliability.

## Tool outcome telemetry

Each AI tool execution records one outcome and its elapsed time in a 512-entry rolling ring. The administrator-only health snapshot exposes window success/failure counts, error rate, and P50/P95/P99 execution latency. Recording is O(1); snapshot calculation is O(W log W) for the bounded window W. This is deliberately scoped to AI tool execution; it is not represented as a complete metric for every Discord command or every external subsystem.

 
## Production hardening: bounded plans and verified execution

Administrative routing remains application-controlled. The model returns one validated JSON intent or an `execute_plan` containing at most three allowlisted channel/role steps. The application resolves current guild entities by name, preflights every step, records the complete plan and idempotency keys in SQLite, requires requester-bound confirmation, and executes sequentially. Each step is revalidated and read-after-write verified. A failure or uncertain result stops the plan; unattempted steps are reported explicitly. This is not a model-driven autonomous tool loop.

The canonical `ai_action_runs` and `ai_action_steps` tables are additive. Each step transitions through `prepared`, `executing`, `succeeded`, `failed`, or `outcome_unknown`. Pending confirmation buttons remain process-local and are invalid after restart. On startup, old prepared steps are invalidated and old executing steps become `outcome_unknown`; the application never replays them automatically.

Context is scoped by guild, channel, and requester, has a 30-minute TTL, and stores at most eight messages. Provider input budgeting uses a conservative multilingual token estimate. SQLite FTS5 remains the only retrieval index; ranking adds source weighting and bounded freshness decay, while incompatible writes to an existing memory key create an explicit conflict record instead of silently overwriting the current fact.

Web research uses bounded query expansion, URL deduplication, source ranking, DNS and redirect checks, and Jina page extraction. Search snippets are not citations. A page is eligible for summarization/citation only after it was read and Prompt Guard returned an explicit SAFE signal. Retrieved page data remains untrusted and cannot authorize tools.

## Wispbyte persistence and migration safety

The runtime uses the persistent directory configured by `BOT_DATA_DIR`; no Wispbyte mount path is assumed by the application. Before an additive schema release, create a SQLite-safe online backup while the database is open (for example, SQLite CLI `.backup` against the canonical database) and run `PRAGMA integrity_check` against the backup. Do not copy only the main `.sqlite` file while WAL writes may be active. Keep the previous database and legacy migration inputs until the release and restart checks have passed.


### Task-aware provider tie-breaking and compact conversation recap

The free provider router receives a deterministic task class (research, technical, administration, multilingual, or casual). Task affinity is a deliberately small score adjustment used only after provider eligibility; hard circuit states, measured success, latency, and remaining quota remain dominant. Unknown task classes use neutral affinity. This is a heuristic preference, not a claim of a measured model benchmark.

Conversation storage keeps the newest complete dialogue turns and carries older turns into a bounded, extractive recap labelled as context rather than instructions. The recap is created locally without another model call, redacts common secrets and Discord identifiers, and remains scoped to the same guild, channel, requester, and existing TTL. The latest turns remain verbatim. This keeps useful older context without growing provider prompts indefinitely.
