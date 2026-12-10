# SK AI Deployment and Manual Setup

## Safety default

SK_AI_ENABLED=false. The AI module is not activated until the owner explicitly changes it.

## Prerequisites

- Node.js 26.13.0, matching package.json, CI and the production container.
- The existing SK Moderator service and its existing persistent Railway volume.
- No new Railway service, volume, paid plan, or billing configuration.

## Existing persistent storage

The existing Railway service uses BOT_DATA_DIR=/app/data and the already-mounted persistent volume at /app/data. The canonical SQLite database is /app/data/sk-moderator.sqlite. It stores AI settings, approved server memory, audit records, quota reservations, provider health, durable jobs, and versioned application-state snapshots. Legacy sk-ai.sqlite and sk-ai-repair.sqlite files are migration sources and are retained after transactional migration. state.json remains a compatibility mirror; the checksummed SQLite snapshots are authoritative. Do not delete or replace the volume/database during troubleshooting. Back up the existing volume before schema-changing releases.

## GitHub owner-approved change workflow

Set `SK_GITHUB_TOKEN` for both Self-repair and the owner-only code-change/rollback PR tools. The legacy `SK_AI_GITHUB_TOKEN` name is accepted as a fallback for older local environments, but new deployments should use only the shared variable. The token needs repository Contents read/write, Pull requests read/write, and Metadata read access. It does not need Administration, Actions, Deployments, or Secrets permissions. The bot may create branches and pull requests, but it cannot merge them or deploy/restart Railway.

## Manual provider setup

1. Create a Groq API key on the Free plan without upgrading or adding a payment method.
2. In Groq Console, open Data Controls and enable Zero Data Retention. Confirm it is active.
3. Set SK_AI_GROQ_ZDR_CONFIRMED=true in Railway Variables only after that confirmation.
4. Create a Cloudflare Workers AI API token with Workers AI Read and Workers AI Edit permissions. Do not enable Workers Paid or prepaid credits.
5. Create a Tavily Researcher API key. Keep Pay As You Go disabled.
6. Optionally create an Exa API key using the free monthly credits. Do not add a payment method or buy credits.
7. Add values directly in Railway Variables. Never paste secrets into Discord, GitHub, or ChatGPT.

Required variables depend on enabled providers:
- SK_AI_ENABLED=true
- GROQ_API_KEY and SK_AI_GROQ_ZDR_CONFIRMED=true (only after verifying Groq ZDR)
- CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (fallback)
- TAVILY_API_KEY (search)
- EXA_API_KEY (optional search fallback)

Model defaults are in .env.example.

## Safe rollout

1. Merge the Pull Request only after owner review.
2. Add provider keys manually to Railway Variables.
3. Confirm Groq ZDR is enabled and no provider has billing enabled.
4. Keep SK_AI_ENABLED=false for the first deployment if you want to verify the code path without activating the assistant.
5. Set SK_AI_ENABLED=true only after reviewing the provider account quotas and permissions.
6. Verify `/health`, `/ready`, and existing moderation commands. `/health` is the Railway liveness check and remains HTTP 200 while the process is alive; its JSON `ready` field reports Discord readiness. `/ready` returns HTTP 503 until the Discord client is online, then HTTP 200. This separation avoids restart loops during temporary Discord gateway outages.
7. Test /ai with a harmless question.
8. Test each write action only in a private test channel and confirm that the button is requester-bound and expires.

This change does not authorize the agent to merge, deploy, add variables, or activate the feature automatically.
