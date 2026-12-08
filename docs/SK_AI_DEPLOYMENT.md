# SK AI Deployment and Manual Setup

## Safety default

SK_AI_ENABLED=false. The AI module is not activated until the owner explicitly changes it.

## Prerequisites

- Node.js 22.13.0 or newer. Node's built-in node:sqlite became available without the experimental flag in Node 22.13.
- The existing SK Moderator service and its existing persistent Railway volume.
- No new Railway service, volume, paid plan, or billing configuration.

## Existing persistent storage

The existing Railway service uses BOT_DATA_DIR=/app/data and the already-mounted persistent volume at /app/data. SQLite is written to /app/data/sk-ai.sqlite. It stores server instructions, up to 100 shared server facts per guild, quota counters, and audit records. It does not store per-member profiles or persistent conversation histories. The existing state.json is not modified.

## Manual provider setup

1. Create a Groq API key on the Free plan without upgrading or adding a payment method.
2. In Groq Console, open Data Controls and enable Zero Data Retention. Confirm it is active.
3. Create a Cloudflare Workers AI API token with Workers AI Read and Workers AI Edit permissions. Do not enable Workers Paid or prepaid credits.
4. Create a Tavily Researcher API key. Keep Pay As You Go disabled.
5. Optionally create an Exa API key using the free monthly credits. Do not add a payment method or buy credits.
6. Add values directly in Railway Variables. Never paste secrets into Discord, GitHub, or ChatGPT.

Required variables:
- SK_AI_ENABLED=true
- GROQ_API_KEY
- CLOUDFLARE_ACCOUNT_ID
- CLOUDFLARE_API_TOKEN
- TAVILY_API_KEY
- EXA_API_KEY (optional fallback)

Model defaults are in .env.example.

## Safe rollout

1. Merge the Pull Request only after owner review.
2. Add provider keys manually to Railway Variables.
3. Confirm Groq ZDR is enabled and no provider has billing enabled.
4. Keep SK_AI_ENABLED=false for the first deployment if you want to verify the code path without activating the assistant.
5. Set SK_AI_ENABLED=true only after reviewing the provider account quotas and permissions.
6. Verify /health and existing moderation commands.
7. Test /ai with a harmless question.
8. Test each write action only in a private test channel and confirm that the button is requester-bound and expires.

This change does not authorize the agent to merge, deploy, add variables, or activate the feature automatically.
