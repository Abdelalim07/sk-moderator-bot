# SK AI Deployment and Manual Setup

## Safety defaults

- `SK_AI_ENABLED=false`: the assistant is opt-in and does not register AI slash commands until enabled.
- `SK_AI_V2_ROUTER_ENABLED=true`: the stable, bounded V2 intent router is enabled when the assistant is active.
- `SK_AI_ADVANCED_INTENTS_ENABLED=false`: keep unfinished advanced code-change/self-repair intents disabled.
- `SK_AI_OWNER_DM_ENABLED=true`: preserves the owner-only DM assistant path.
- Automatic, unprompted replies in `#ai-chat` are OFF by default. Members can start a chat by mentioning the bot; an authorized guild owner/administrator can explicitly opt the channel into public replies.
- `SK_AI_ANTHROPIC_MONTHLY_CAP_USD=0` and an empty `ANTHROPIC_API_KEY` keep the optional paid provider disabled.

## Prerequisites

- Node.js 26.13.0, matching package.json, CI and the production container.
- The existing SK Moderator service and its existing persistent data directory/volume.
- No new host, service, volume, paid plan, or billing configuration is required.

## Wispbyte deployment

1. Keep `server.mjs` as the startup file and use the Node.js 26 runtime.
2. Configure variables in Wispbyte's server **Startup → Environment Variables**, or place them in a root-level `.env` file in the server working directory. Never commit the real `.env` file.
3. The current `server.mjs` loads the root `.env` before importing application modules, so module-level AI configuration sees the values.
4. Keep Wispbyte's assigned port intact. The server binds to `SERVER_PORT` first, then `PORT`, and only then falls back to 3000. Do not replace the host-assigned port with an assumed value.
5. Set `SK_AI_ENABLED=true` only after at least one inference provider is configured. Restart the server after changing environment variables.
6. Check the host's public `/health` endpoint. Require `bot.ready=true`, `aiState.enabled=true`, and `aiState.status=ready`. Then check `/ready` returns HTTP 200. An `aiState.status=error` value means the bot can be online while the AI provider/module is not healthy.
7. Mention the bot in a private test channel and send a harmless question. The public channel still requires a mention unless the authorized owner/admin explicitly opts in to unprompted replies.

## Existing persistent storage

On Railway, the existing service uses `BOT_DATA_DIR=/app/data` and its already-mounted persistent volume at `/app/data`. The canonical SQLite database is `/app/data/sk-moderator.sqlite`. It stores AI settings, approved server memory, audit records, quota reservations, provider health, durable jobs, and versioned application-state snapshots. Legacy `sk-ai.sqlite` and `sk-ai-repair.sqlite` files are migration sources and are retained after transactional migration. `state.json` remains a compatibility mirror; the checksummed SQLite snapshots are authoritative.

On Wispbyte, keep `BOT_DATA_DIR` pointed to a persistent directory supported by that server. Do not point it at an ephemeral cache/temp directory. Never delete or replace the existing database, state files, or mounted volume during troubleshooting. Back up the existing data before schema-changing releases.

## Provider setup and cost controls

1. Groq Free: configure `GROQ_API_KEY` only after enabling and verifying Zero Data Retention in Groq Console → Data Controls. Only then set `SK_AI_GROQ_ZDR_CONFIRMED=true`; otherwise the application intentionally ignores the Groq key. The current model default is `openai/gpt-oss-20b`.
2. Cloudflare Workers AI: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are the fallback inference credentials. Use only the Workers AI permissions required by the provider. The current model default is `@cf/openai/gpt-oss-20b`.
3. Web search: `TAVILY_API_KEY` is primary and `EXA_API_KEY` is the optional fallback. Do not enable Tavily Pay As You Go or add a payment method just to recover quota.
4. Keep `ANTHROPIC_API_KEY` empty and `SK_AI_ANTHROPIC_MONTHLY_CAP_USD=0` for a strictly free deployment. Do not raise the cap unless paid inference is explicitly approved.
5. Never paste provider keys into Discord, GitHub, or ChatGPT, and never print environment values in logs.

## Railway deployment and history

The existing Railway project is a separate, older deployment target. Its `sk-moderator-bot` service is configured from `master`; do not treat Railway's variables as Wispbyte's variables, and do not run both hosts with the same Discord token at once. The Wispbyte host is the active runtime when its health endpoint reports the connected Discord bot.

The Railway service uses the existing persistent volume mounted at `/app/data`. Do not create a replacement service or volume during this recovery. Keep the existing data path and verify its latest deployment before performing any rollback or redeploy.

## GitHub owner-approved change workflow

Set `SK_GITHUB_TOKEN` only when enabling owner-approved code PR/Self-repair workflows. The legacy `SK_AI_GITHUB_TOKEN` name is accepted as a fallback for older local environments. The token needs repository Contents read/write, Pull requests read/write, and Metadata read access. It does not need Administration, Actions, Deployments, or Secrets permissions. The bot may create branches and pull requests, but it cannot merge them or deploy/restart Railway.

## Safe rollout

1. Review and merge code changes only through the approved pull request workflow.
2. Add provider keys directly to the active host's environment settings; never place secrets in Git.
3. Verify provider quotas, data-retention settings, and free-tier restrictions before enabling any provider.
4. Set `SK_AI_ENABLED=true` only when at least one inference provider is configured and verified.
5. Verify `/health` and `/ready`, then test `/ai` with a harmless question.
6. Run `/ai-doctor` in the production guild to inspect LLM, search, Discord, Fleet, and SQLite checks.
7. Test write actions only in a private test channel and confirm that the requester-bound confirmation expires as expected.

This setup guide does not authorize code merging, paid provider activation, or secrets disclosure.
