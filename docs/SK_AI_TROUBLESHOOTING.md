# SK AI Troubleshooting

## /ai command is missing

- Confirm SK_AI_ENABLED=true.
- Wait for the bot to reconnect and register guild commands.
- Check that the bot has applications.commands scope.

## Assistant says no provider is configured

- Check that GROQ_API_KEY exists in Railway Variables.
- If Groq is unavailable, check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.
- Never print the variable values into logs or chat.

## Groq request fails

- Check Groq Console > Limits for the exact Free-plan model limits.
- Confirm openai/gpt-oss-120b is enabled for the project.
- Check whether the daily or token limit has been reached.
- Confirm ZDR is enabled in Data Controls.

## Web search fails

- Check Tavily key and free credits.
- Check Exa key and monthly credit balance.
- Do not enable Pay As You Go to fix an exhausted free quota.
- Jina Reader accepts only public HTTPS URLs and has a local 18 RPM limit.

## A confirmation button does not work

- The button is valid for only 120 seconds.
- Only the original requester can use it in the original server.
- Restarting the bot invalidates pending actions.
- The bot rechecks permissions and role hierarchy before execution.

## SQLite errors

- Confirm BOT_DATA_DIR points to the existing persistent mount.
- Confirm the process can write to /app/data.
- Do not delete sk-ai.sqlite, state.json, or the volume to troubleshoot.
- Check disk capacity before changing storage configuration.

## Disable the feature immediately

Set SK_AI_ENABLED=false in Railway Variables and redeploy using the normal owner-approved process. Existing SK Moderator commands do not depend on the AI module.
