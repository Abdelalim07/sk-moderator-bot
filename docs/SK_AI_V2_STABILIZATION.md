# SK AI V2 stabilization

## Runtime behavior

- Common English and Egyptian Arabic public-chat and moderation commands use deterministic parsing.
- Other requests use a single JSON-only intent classification request. The allowlisted executor remains responsible for member/role/channel name resolution, authorization, hierarchy checks, and confirmation.
- Only one consequential operation is executed per request. The result is re-fetched from Discord, Fleet, or SQLite before success is reported.
- Search is Tavily-first with direct Exa fallback. Missing credentials and quota exhaustion are returned as explicit, coded errors.
- Search snippets are treated as untrusted input. The no-tools summarization request may cite only the URLs returned by search.
- Free-form LLM calls are reserved for ordinary chat and search summaries. The classifier does not receive callable tools.
- Provider/search/Fleet calls time out after 10 seconds; the assistant enforces a 25-second total request budget and one provider retry before fallback.
- Groq defaults to `openai/gpt-oss-20b`, low reasoning for JSON classification, 512 output tokens, and a 7,200 TPM reservation ceiling.
- `SK_AI_V2_ROUTER_ENABLED=true` enables the stabilized router. `SK_AI_ADVANCED_INTENTS_ENABLED=false` disables unfinished self-repair, code-change, and role-DM campaign intents.

## Health and diagnostics

`/health` and `/ready` expose a secret-free `aiState` object separate from Discord Gateway state. Its status is `starting`, `ready`, `error`, or `disabled`.

The actual Discord guild owner can run `/ai-doctor`. It performs live LLM JSON, Tavily/Exa search, Discord member-fetch (dry run), Fleet room-list, and SQLite integrity checks. Each check reports PASS/FAIL, latency, and error code.

## Merge

1. Open the PR from `feat/ai-agent-v2` to `master`.
2. Review the full diff and test results; require all GitHub Actions checks to pass.
3. Choose **Squash and merge** in GitHub after review. Do not merge while any required check is pending or failing.
4. Confirm Railway deploys the resulting merge commit. This workflow does not merge or deploy automatically.

## Post-deploy validation

```bash
curl -fsS https://sk-moderator-bot-production.up.railway.app/health | jq '{commitSha,ready,bot,aiState}'
curl -fsS https://sk-moderator-bot-production.up.railway.app/ready | jq '{ready,commitSha}'
```

Expected: `commitSha` equals the merged commit; `aiState.enabled` is `true`; `aiState.status` is `ready`; and `ready` is `true`. Then run `/ai-doctor` in the production guild and require all five checks to pass. Verify the bot remains DND.
