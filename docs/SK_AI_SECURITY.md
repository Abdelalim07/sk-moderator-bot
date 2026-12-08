# SK AI Security Model

## Trust boundaries

- System instructions are application-owned and are never editable by ordinary members.
- Discord user messages are untrusted user input.
- Search results and extracted webpages are untrusted external content.
- Tool names and JSON schemas are defined in code. The model cannot invent executable tools.
- Prompt Guard is advisory only and never grants or denies authorization. It is not evaluated for Arabic.

## Permissions

The application checks actual Discord membership and permissions. The model is never the authorization authority.

- AI instruction changes require the existing isAdmin policy: server owner, native Administrator, or a configured Administrator role.
- Channel creation requires administrator authorization plus Manage Channels for both requester and bot.
- Channel posting requires administrator authorization, requester Manage Messages, and bot Send Messages in the destination.
- Role assignment/removal requires administrator authorization, requester and bot Manage Roles, and the existing roleHierarchyError checks for actor hierarchy, bot hierarchy, target hierarchy, managed roles, @everyone, protected roles, and Administrator roles.

## Confirmation protocol

Every write action is prepared, not executed, by a model tool call.

- A cryptographically random confirmation ID is generated.
- Pending state is held in memory only.
- The proposal is bound to guild ID, original requester ID, action name, and a SHA-256 digest of normalized arguments.
- It expires after 120 seconds.
- Only the original requester in the original guild can confirm.
- The pending item is deleted before execution, making the confirmation one-time.
- Permissions, bot permissions, target, and role hierarchy are checked again at execution time.
- A process restart invalidates all pending actions.

## Discord mention safety

All assistant replies and AI-generated channel posts use allowedMentions: { parse: [] }. The assistant cannot trigger @everyone, @here, user, or role mentions through generated text.

## Logging and privacy

- Do not log prompts, model completions, webpage bodies, API keys, or conversation histories.
- Audit records contain guild ID, actor ID, action name, status, and bounded action identifiers.
- Audit retention is 30 days.
- Persistent memory is guild-scoped, limited to 100 facts of up to 1,000 characters each, and has no member-profile fields.
- Memory writes/deletions require an administrator request and the same one-time confirmation workflow as other changes. Discord mentions/IDs, mass mentions, email addresses, and phone-like contact strings are rejected by the memory writer.
- No persistent member profiles or per-member memory are stored.
- API secrets are read only from environment variables and are never returned by the assistant.

## Limitations

The confirmation control protects only the write tools explicitly registered in tools.mjs. Never add a new write tool without adding authorization checks, argument validation, confirmation, revalidation, tests, and audit coverage.
