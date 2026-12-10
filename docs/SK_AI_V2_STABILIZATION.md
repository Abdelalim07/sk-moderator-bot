# SK AI V2 stabilization

## Runtime

- Common English and Egyptian Arabic admin commands use deterministic fast paths.
- Other requests use one JSON-only `{intent,args}` classification request. The existing entity resolver, authorization, role hierarchy checks and deterministic executor remain authoritative.
- One consequential operation per request; re-fetch Discord/Fleet/SQLite state before reporting success.
- Search calls Tavily directly and falls back to Exa. Missing keys and exhausted quotas return explicit coded errors. Only retrieved snippets are sent to a no-tools LLM summary with citations.
- Free-form LLM calls are reserved for normal chat and search summaries; classification does not receive callable tools.
- Provider/search/Fleet calls have a 10-second timeout; total assistant budget is 25 seconds. One retry is permitted before provider fallback; history is capped at eight messages.
- Default Groq model `openai/gpt-oss-20b`, low reasoning for JSON routing, 512 output tokens, and a 7,200 TPM reservation threshold.
- `SK_AI_V2_ROUTER_ENABLED=true` enables the stable router. `SK_AI_ADVANCED_INTENTS_ENABLED=false` keeps unfinished code-change/self-repair features disabled. Existing role-DM campaign support remains enabled.

## Diagnostics

`/health` and `/ready` expose secret-free `aiState` separately from Discord Gateway state. The actual guild owner can run `/ai-doctor` for live LLM, search, Discord dry-run, Fleet and SQLite checks with PASS/FAIL, latency, and error code.

## Merge steps

1. Review PR #25 from `feat/ai-agent-v2` into `master`.
2. Require all GitHub Actions checks to finish green and review the full diff.
3. Use **Squash and merge** only after review.
4. Confirm Railway deploys the resulting merge commit. This PR does not merge or deploy itself.

## Post-deploy

```bash
curl -fsS https://sk-moderator-bot-production.up.railway.app/health | jq '{commitSha,ready,bot,aiState}'
curl -fsS https://sk-moderator-bot-production.up.railway.app/ready | jq '{ready,commitSha}'
```

Expected: merged SHA appears in `commitSha`; `aiState.enabled` is true and `aiState.status` is `ready`. Then run `/ai-doctor` in the production guild and require 5/5 PASS.
