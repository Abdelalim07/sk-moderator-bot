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
6. Set **SK_RELEASE_SHA** in Wispbyte Startup -> Environment Variables to the full 40-character Git commit SHA being deployed. The /health and /ready endpoints then report it as commitSha; GITHUB_SHA and the historical RAILWAY_GIT_COMMIT_SHA are accepted as fallbacks. Update this variable on every release so production version checks remain exact.
7. Check the host's public `/health` endpoint. Require `bot.ready=true`, `aiState.enabled=true`, and `aiState.status=ready`. Then check `/ready` returns HTTP 200. An `aiState.status=error` value means the bot can be online while the AI provider/module is not healthy.
8. Mention the bot in a private test channel and send a harmless question. The public channel still requires a mention unless the authorized owner/admin explicitly opts in to unprompted replies.

## Existing persistent storage

The canonical SQLite database is `BOT_DATA_DIR/sk-moderator.sqlite`. It stores AI settings, approved server memory, audit records, quota reservations, provider health, durable jobs, and versioned application-state snapshots. Legacy `sk-ai.sqlite` and `sk-ai-repair.sqlite` files are migration sources and are retained after transactional migration. `state.json` remains a compatibility mirror; the checksummed SQLite snapshots are authoritative. Wispbyte is the active target; no specific mount path is assumed here.

On Wispbyte, keep `BOT_DATA_DIR` pointed to a persistent directory supported by that server. Do not point it at an ephemeral cache/temp directory. Never delete or replace the existing database, state files, or mounted volume during troubleshooting. Before a schema-changing release, stop the bot cleanly or use SQLite's online backup API while the database remains open; do not copy only `sk-moderator.sqlite` while WAL is active.

### SQLite-safe backup before schema changes

With Node.js 26, use `node:sqlite`'s `DatabaseSync.backup()` while the database is open, for example:

```js
import { DatabaseSync } from 'node:sqlite';
const source = new DatabaseSync(`${process.env.BOT_DATA_DIR}/sk-moderator.sqlite`);
await source.backup(`${process.env.BOT_DATA_DIR}/sk-moderator.pre-upgrade.sqlite`);
source.close();
```

Verify the backup independently with `PRAGMA integrity_check;` before deploying. Alternatively, stop the bot cleanly, checkpoint the WAL, and make a coordinated copy of the database files. Keep the original and legacy migration sources until post-upgrade integrity and restart checks pass.

## Provider setup and cost controls

1. Groq Free: configure `GROQ_API_KEY` only after enabling and verifying Zero Data Retention in Groq Console → Data Controls. Only then set `SK_AI_GROQ_ZDR_CONFIRMED=true`; otherwise the application intentionally ignores the Groq key. The current model default is `openai/gpt-oss-20b`; local RPD default is 90 until account headers confirm the real limit.
2. Cloudflare Workers AI: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are the fallback inference credentials. Use only the Workers AI permissions required by the provider. The current model default is `@cf/openai/gpt-oss-20b`.
3. Web search: `TAVILY_API_KEY` is primary and `EXA_API_KEY` is the optional fallback. Do not enable Tavily Pay As You Go or add a payment method just to recover quota.
4. Keep `SK_AI_ANTHROPIC_ENABLED=false`, `ANTHROPIC_API_KEY` empty, and `SK_AI_ANTHROPIC_MONTHLY_CAP_USD=0` for a strictly free deployment. Do not raise the cap unless paid inference is explicitly approved.
5. Never paste provider keys into Discord, GitHub, or ChatGPT, and never print environment values in logs.

## Legacy deployment notes

Railway references in older deployment notes are historical only. Wispbyte is the active deployment target for this upgrade. Do not copy or infer environment values, volume paths, or secrets between hosts, and do not run two active bot instances with the same Discord token.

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

 
## SQLite-safe backup before schema-changing releases

The canonical database is `$BOT_DATA_DIR/sk-moderator.sqlite`. Do not assume that copying this file alone while the service is running is safe: committed changes may still be in the WAL. Before an upgrade, use SQLite's online backup operation against the live database, for example with the SQLite CLI:

```sh
sqlite3 "$BOT_DATA_DIR/sk-moderator.sqlite" ".backup '$BOT_DATA_DIR/sk-moderator.pre-upgrade.sqlite'"
sqlite3 "$BOT_DATA_DIR/sk-moderator.pre-upgrade.sqlite" "PRAGMA integrity_check;"
```

Require the integrity check to return `ok`. If the SQLite CLI is unavailable, use an online backup API compatible with the deployed Node.js 26.13.0 runtime, or stop the service cleanly, checkpoint the WAL, and copy the complete database state. Never remove the original database, its WAL/SHM files, or legacy migration sources as part of backup.

## AI safety defaults and plan execution

Keep `SK_AI_ANTHROPIC_ENABLED=false` and `SK_AI_ANTHROPIC_MONTHLY_CAP_USD=0` for zero-spend inference. A key by itself does not enable Anthropic. Groq remains gated by the explicit ZDR acknowledgement and uses a conservative 90 RPD local fallback until response headers establish account limits.

Channel/role plans are limited to three validated steps. All steps are preflighted before execution and the full plan requires requester-bound confirmation. A restart invalidates outstanding confirmations. An interrupted executing step is recorded as `outcome_unknown`; never click a stale confirmation or blindly repeat an uncertain send/create. Reconcile the live Discord/Fleet state first.

Wispbyte's live `BOT_DATA_DIR`, provider credentials, retention settings, and account-level quotas must be inspected in the host console by the operator. Values in `.env.example` are examples only, not a statement of production configuration.
