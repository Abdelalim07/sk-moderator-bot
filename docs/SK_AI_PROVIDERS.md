# SK AI Providers and Free-Tier Guardrails

Terms and limits can change. Verify provider dashboards before enabling the feature. The code never enables billing, upgrades a plan, or configures a payment method.

## Groq primary

- Model: `openai/gpt-oss-20b` (matches the runtime and `.env.example`).
- Endpoint: Groq OpenAI-compatible chat completions.
- Groq's published rate-limit table lists 1,000 requests/day and 8,000 tokens/minute for this model in the Developer-plan table. This is not a guarantee for the Free plan. The exact account limits are visible in the account console and are returned in rate-limit headers.
- The application uses a conservative local default of 90 requests/day (90% of the public 100-RPD Free allowance) and 7,200 TPM, then tightens limits to 90% of the account's observed headers. It never assumes Developer-plan limits apply to a Free account.
- Enable Zero Data Retention manually in Groq Console > Data Controls. ZDR is not activated by the API key. Verify that the account shows ZDR enabled before using real Discord content. The application ignores GROQ_API_KEY unless SK_AI_GROQ_ZDR_CONFIRMED=true, so no prompt is sent to Groq before the owner explicitly confirms the setting.
- Prompt Guard model: meta-llama/llama-prompt-guard-2-86m. It is a signal only, not a policy gate, and its Arabic performance is not assumed.

Official references:
- https://console.groq.com/docs/rate-limits
- https://console.groq.com/docs/your-data
- https://console.groq.com/docs/tool-use/overview

## Optional Anthropic hard-turn provider

- Model: `claude-sonnet-5-5`, selected only when `ANTHROPIC_API_KEY` is set and the request is classified as a hard turn (long/code-heavy requests or technical terms such as debug, architecture, implementation, regression, security review, and troubleshooting). Simple chat continues on the configured free providers.
- Uses the Anthropic Messages API (`POST /v1/messages`) and converts the existing tool schema and tool-result protocol; application-side authorization still runs before any Discord or Fleet mutation.
- Prompt caching is requested for the stable system instructions/tool schema. Cache use depends on Anthropic's API cache eligibility and usage response; actual cached-token counts reconcile the local spend counter.
- Anthropic is disabled by default. It is eligible only when `SK_AI_ANTHROPIC_ENABLED=true`, `ANTHROPIC_API_KEY` is present, and `SK_AI_ANTHROPIC_MONTHLY_CAP_USD` is a valid positive value (maximum USD 100). Missing or invalid caps resolve to USD 0. A conservative estimated reservation is recorded before each request, then reconciled against actual input/output/cache usage. When disabled, capped, or unavailable, the router remains on Groq and Cloudflare.
- This is an optional paid provider: usage can incur charges with the linked Anthropic account. The bot does not enable billing or add a payment method. Never add the API key to source control.

Official references:
- https://docs.anthropic.com/en/api/messages
- https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
- https://docs.anthropic.com/en/about-claude/pricing

## Cloudflare Workers AI fallback

- Model: @cf/openai/gpt-oss-20b.
- Workers Free allocation: 10,000 neurons per day, reset at 00:00 UTC.
- Cloudflare says standard Workers AI inference has zero data retention and customer content is not used to train models.
- The application stops at 9,000 neurons (90% of the free allocation). Before each request it reserves a conservative estimate using up to two input tokens per character plus the configured maximum output. When the API returns token usage, it reconciles the reservation using Cloudflare's published model conversion: 18,182 neurons per million input tokens and 27,273 neurons per million output tokens for gpt-oss-20b. If usage metadata is absent, the conservative reservation remains. The dashboard remains the account-level source of truth because other apps on the same account can consume the shared allocation.
- GPT-OSS models use Cloudflare's non-streaming Responses API (`/ai/v1/responses`) rather than Chat Completions. Reasoning effort defaults to `low` unless an explicit supported `low`, `medium`, or `high` value is requested. Non-GPT-OSS Workers AI models continue using Chat Completions.
- Tool history is translated to Responses `function_call` / `function_call_output` items and function tools use the Responses tool schema. The adapter returns only visible assistant text, refusal content, and tool calls; reasoning items are never copied into user-facing output or diagnostics.
- An `incomplete` response caused by `max_output_tokens` is classified as an output-limit failure instead of an empty completion. Logs retain only bounded response status, output/content types, token counts, and item counts; never reasoning text or message content. Input reservation includes the serialized tool schema.
- The selected gpt-oss-20b model is not among the models listed by Cloudflare as requiring a paid billing method in the current pricing docs. Re-check before use.

Official references:
- https://developers.cloudflare.com/workers-ai/platform/pricing/
- https://developers.cloudflare.com/workers-ai/platform/data-usage/
- https://developers.cloudflare.com/workers-ai/models/gpt-oss-20b/
- https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/

## Tavily search

- Primary search uses the basic search depth.
- Tavily Researcher currently provides 1,000 credits/month and does not require a card.
- Basic search uses one credit.
- The application stops at 900 locally recorded credits.
- Do not turn on Pay As You Go.

Official references:
- https://www.tavily.com/pricing
- https://help.tavily.com/articles/8298987937-billing-credits-usage-limits

## Exa fallback search

- Fallback uses the Lite Search endpoint.
- Exa currently states that its Free tier includes $10 monthly credits and does not require a payment method. Lite Search is listed at $4 per 1,000 requests.
- The application reserves $0.004 per request and stops at $9 of locally tracked use.
- Do not add a payment method or purchase credits. If the account balance is used by another application, the provider may stop early.

Official references:
- https://exa.ai/pricing
- https://docs.exa.ai/reference/search
- https://tpc-search.exa.ai/how-to-search-the-web-and-extract-content-programmatically-with-one-api

## Jina Reader

- No-key Reader limit: 20 requests per minute; the application uses 18 RPM.
- Reader API does not require a key for basic public URL extraction.
- Jina states API requests, inputs, and outputs are not used to train its models.

Official references:
- https://jina.ai/en-US/api-dashboard/rate-limit/
- https://jina.ai/reader/

## Important shared-account limitation

Local counters measure usage made by this bot only. Other applications using the same provider account can consume shared quotas. Provider headers are used where available; dashboard monitoring remains necessary.

 
## Production hardening addendum

The runtime default remains Groq `openai/gpt-oss-20b`, then Cloudflare `@cf/openai/gpt-oss-20b` using health, latency, and quota-headroom ranking. The local Groq daily admission fallback is now **90 requests/day** pending live account headers; this is a conservative application guard, not a vendor entitlement. Groq's actual organization limits must be read from response headers and the provider console. Groq remains disabled unless `SK_AI_GROQ_ZDR_CONFIRMED=true`.

Anthropic Sonnet 5.5 is opt-in only. The router requires `SK_AI_ANTHROPIC_ENABLED=true`, a non-empty `ANTHROPIC_API_KEY`, and a positive `SK_AI_ANTHROPIC_MONTHLY_CAP_USD`. Missing or invalid caps mean zero spend. Keep the flag false and cap at zero for a no-paid-inference deployment. The API version remains `2026-10-21`; temperature and top_p are omitted from Anthropic Messages requests.

Tavily, Exa Lite, and Jina use atomic SQLite quota admission. Search expansion is limited to the original query plus at most two variants. Tavily is primary; Exa is the fallback when the primary fails or returns no usable result. Jina reads selected public pages after redirect/DNS validation. Only pages with a successful read and explicit SAFE Prompt Guard result are passed to the summarizer. Search snippets alone are never cited.
