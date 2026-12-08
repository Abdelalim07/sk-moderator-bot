# SK AI Security Model

## Trust boundaries

- System instructions are application-owned and are never editable by ordinary members.
- Discord user messages are untrusted user input.
- Search results and extracted webpages are untrusted external content.
- Tool names and JSON schemas are defined in code. The model cannot invent executable tools.
- Prompt Guard is advisory only and never grants or denies authorization. It is not evaluated for Arabic.

## Permissions

The application checks actual Discord membership and permissions. The model is never the authorization authority.

- Every server member may chat without a bot mention in the configured #ai-chat channel. This grants access to conversation only; it does not grant Discord permissions or administrative tool access.
- Only the actual guild owner may enable or disable the public-chat exception through the AI tool. The setting is stored in SQLite and does not modify Discord channel permission overwrites.
- Private server structure, live Fleet room/player listings, and internal bot health details require the actual server owner or native Discord Administrator permission.

- AI instruction changes require the existing isAdmin policy: server owner, native Administrator, or a configured Administrator role.
- Channel creation requires administrator authorization plus Manage Channels for both requester and bot.
- Channel posting requires administrator authorization, requester Manage Messages, and bot Send Messages in the destination.
- Role assignment/removal requires administrator authorization, requester and bot Manage Roles, and the existing roleHierarchyError checks for actor hierarchy, bot hierarchy, target hierarchy, managed roles, @everyone, protected roles, and Administrator roles.

## Confirmation protocol

Supported writes requested by the verified guild owner execute immediately after the application checks `actorId === guild.ownerId` server-side. The model cannot claim owner status. Other administrators retain the existing confirmation flow:

- A cryptographically random confirmation ID is generated.
- Pending state is held in memory only.
- The proposal is bound to guild ID, original requester ID, action name, and a SHA-256 digest of normalized arguments.
- It expires after 120 seconds.
- Only the original requester in the original guild can confirm.
- The pending item is deleted before execution, making the confirmation one-time.
- Permissions, bot permissions, target, and role hierarchy are checked again at execution time.
- A process restart invalidates all pending actions.

Role-targeted DM campaigns are restricted to one or more exact existing roles (OR logic), exclude bots, deduplicate members by Discord ID, cap the recipient count, use an idempotency reservation plus an audience cooldown, and send one DM per eligible member. Per-recipient mentions are allowlisted individually; `@everyone`, `@here`, and role mentions are never parsed. A campaign never queries arbitrary guild-wide recipients.

## Discord mention safety

Assistant replies and AI-generated channel posts disable mention parsing. Campaign DMs also set `parse: []` and `roles: []`, and allow only the current recipient's user ID when an individual mention is explicitly requested. Text containing `@everyone`, `@here`, or another user's mention cannot notify them.

## Logging and privacy

- Do not log prompts, model completions, webpage bodies, API keys, or conversation histories.
- Audit records contain guild ID, actor ID, action name, status, and bounded action identifiers.
- Audit retention is 30 days.
- Persistent memory is guild-scoped, limited to 100 facts of up to 1,000 characters each, and has no member-profile fields.
- Memory writes/deletions require an administrator request. The verified owner executes immediately; other administrators use the same one-time confirmation workflow as other changes. Discord mentions/IDs, mass mentions, email addresses, and phone-like contact strings are rejected by the memory writer.
- No persistent member profiles or per-member long-term memory are stored. Conversation context is isolated by guild, channel, and user, capped at 16 messages, and expires after 30 minutes of inactivity.
- Shared knowledge is limited to up to 100 non-sensitive, administrator-approved server facts. Public members cannot write shared memory; the assistant never automatically promotes raw member messages into the knowledge store.
- Public web research is on-demand. The assistant does not update model weights, execute self-modifying code, or grant itself new Discord permissions.
- API secrets are read only from environment variables and are never returned by the assistant.

## Limitations

Authorization and execution controls protect only write tools explicitly registered in `tools.mjs` and `actions.mjs`. Never add a write tool without server-side authorization, argument validation, the correct owner/confirmation workflow, revalidation, regression tests, and audit coverage.

Activity filtering is explicit: the default `discord_presence` source treats online/idle Discord status only as a community-activity proxy, not proof of Starblast gameplay. `starblast_activity` requires a visible Discord activity named Starblast; `none` disables active-only campaigns. No Discord-to-game identity mapping is inferred from usernames.
