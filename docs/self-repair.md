# SK Moderator self-repair

Self-repair is an owner-only, PR-first workflow. It does not edit the live checkout, execute generated code, run shell commands, or deploy directly.

## Owner commands

- `!repair` — diagnose the latest stored runtime error.
- `!repair <fingerprint>` — diagnose a specific grouped error.
- `!feature <request>` — submit an owner-requested feature through the same review pipeline.
- A repeated runtime error (three occurrences within ten minutes) sends the verified server owner a DM with a Fix button.
- After a PR is opened, use Check CI. Approve and Reject controls appear only after all reported checks pass.
- Approve merges the verified PR only after checking CI again. Reject closes the PR without merging.

## Required Railway variables

- `SK_GITHUB_TOKEN`: repository-scoped GitHub token for Abdelalim07/sk-moderator-bot. Keep it only in Railway Variables.
- `GROQ_API_KEY`: provider key used to prepare the proposed patch.
- `SK_AI_GROQ_ZDR_CONFIRMED=true`: explicit confirmation gate required before self-repair sends source context to the configured Groq endpoint.
- `SK_AI_GROQ_MODEL`: optional model override; defaults to the existing SK AI model.
- `SK_SELF_REPAIR_HEALTH_URL`: optional HTTPS URL ending in `/health`. If absent, the service builds it from `RAILWAY_PUBLIC_DOMAIN`.

The app exposes `RAILWAY_GIT_COMMIT_SHA` in its `/health` response so the owner approval flow can verify the deployed commit. Railway deploy configuration uses `healthcheckPath: /health`; an unhealthy release must not replace the last healthy deployment.

## Guardrails

- Error messages and stacks are redacted before SQLite persistence. Errors are grouped by a stable fingerprint and old records are pruned after 30 days.
- The model may only propose changes to approved AI modules, the pure tracker core, tests, and documentation. It must include a regression test.
- Permission, authorization, audit, storage, database, bot command routing, self-repair, self-modification, deployment, secret, and CI files are protected.
- Generated patches cannot contain credentials and cannot use shell, eval, child_process, dynamic execution, or network calls.
- Branches use `fix/*` and target `master`. Only one open `fix/*` PR is allowed at a time.
- The PR is never merged while checks are pending or failed. Approval and rejection controls are sent only to the verified Discord server owner.
- After merge, the owner receives a result only after the service health endpoint reports the matching `RAILWAY_GIT_COMMIT_SHA`. A merge without a confirmed deployment is reported as unverified.
