# SK AI Security Model

## Trust boundaries

- System instructions are application-owned and are never editable by ordinary members.
- Discord user messages are untrusted user input.
- Search results and extracted webpages are untrusted external content.
- Tool names and JSON schemas are defined in code. The model cannot invent executable tools.
- Prompt Guard is advisory only and never grants or denies authorization. It is not evaluated for Arabic.

## Permissions

The application checks actual Discord membership and permissions. The model is never the authorization authority.

- Unprompted replies in the configured #ai-chat channel are disabled by default for every user, including the server owner. A member must mention the bot unless the actual guild owner or a native Discord Administrator explicitly opts the channel into public chat. This grants access to conversation only; it does not grant Discord permissions or administrative tool access.
- Only the actual guild owner or a native Discord Administrator may enable or disable the public-chat exception through the AI tool. The setting is stored in SQLite and does not modify Discord channel permission overwrites.
- Private server structure, live Fleet room/player listings, and internal bot health details require the actual server owner or native Discord Administrator permission.

- AI instruction changes require the existing isAdmin policy: server owner, native Administrator, or a configured Administrator role.
- Channel creation requires administrator authorization plus Manage Channels for both requester and bot.
- Channel posting requires administrator authorization, requester Manage Messages, and bot Send Messages in the destination.
- Role assignment/removal requires administrator authorization, requester and bot Manage Roles, and the existing roleHierarchyError checks for actor hierarchy, bot hierarchy, target hierarchy, managed roles, @everyone, protected roles, and Administrator roles.

## Confirmation protocol

All consequential write actions require a one-time requester-bound confirmation by default, including actions requested by the server owner. Only the verified guild owner may explicitly enable or disable the per-guild `owner_auto_confirm` setting; it defaults OFF and is persisted in SQLite. When enabled, eligible owner-requested write tools can execute immediately after fresh server-side authorization. Bot permissions, Discord role hierarchy, Fleet room ownership, argument validation, and audit logging still apply. Creating or rolling back bot-code PRs always requires a separate confirmation and is excluded from auto-confirm.

- A cryptographically random confirmation ID is generated.
- Pending state is held in memory only.
- The proposal is bound to guild ID, original requester ID, action name, and a SHA-256 digest of normalized arguments.
- It expires after 120 seconds.
- Only the original requester in the original guild can confirm.
- The pending item is deleted before execution, making the confirmation one-time.
- Permissions, bot permissions, target, Fleet ownership, and role hierarchy are checked again at execution time.
- A process restart invalidates all pending actions.

Bot-code changes are owner-only, branch/PR-only, and restricted to approved AI configuration/provider/search/name files plus docs/tests. Authentication, authorization, audit, confirmation, Fleet execution, database, and self-modification control files are protected. Generated PRs target `feat/ai-agent-v2`. The bot never merges PRs: the owner reviews the diff and CI and merges manually through GitHub. Rollbacks create a new revert PR; they do not force-push or merge automatically. No deployment or Railway restart is triggered.

Role-targeted DM campaigns are restricted to one or more exact existing roles (OR logic), exclude bots, deduplicate members by Discord ID, cap the recipient count, use an idempotency reservation plus an audience cooldown, and send one DM per eligible member. Per-recipient mentions are allowlisted individually; `@everyone`, `@here`, and role mentions are never parsed. A campaign never queries arbitrary guild-wide recipients.

## Discord mention safety

Assistant replies and AI-generated channel posts disable mention parsing. Campaign DMs also set `parse: []` and `roles: []`, and allow only the current recipient's user ID when an individual mention is explicitly requested. Text containing `@everyone`, `@here`, or another user's mention cannot notify them.

## Logging and privacy

- Do not log prompts, model completions, webpage bodies, API keys, or conversation histories.
- Audit records contain guild ID, actor ID, action name, status, and bounded action identifiers.
- Audit retention is 30 days.
- Persistent memory is guild-scoped, limited to 100 facts of up to 1,000 characters each, and has no member-profile fields.
- Memory writes/deletions require an administrator request and a one-time confirmation by default. The verified owner can opt into per-guild auto-confirm; the setting defaults OFF. Discord mentions/IDs, mass mentions, email addresses, and phone-like contact strings are rejected by the memory writer.
- No persistent member profiles or per-member long-term memory are stored. Conversation context is isolated by guild, channel, and user, capped at 16 messages, and expires after 30 minutes of inactivity.
- Shared knowledge is limited to up to 100 non-sensitive, administrator-approved server facts. Public members cannot write shared memory; the assistant never automatically promotes raw member messages into the knowledge store.
- Public web research is on-demand. The assistant does not update model weights or grant itself new Discord permissions. It can propose approved source/documentation changes only through owner-confirmed GitHub PRs; it cannot edit protected authorization/audit/runtime modules, merge without the separate owner control and successful CI, or deploy.
- API secrets are read only from environment variables and are never returned by the assistant.

## Limitations

Authorization and execution controls protect only write tools explicitly registered in `tools.mjs` and `actions.mjs`. Never add a write tool without server-side authorization, argument validation, the correct owner/confirmation workflow, revalidation, regression tests, and audit coverage.

Activity filtering is explicit: the default `discord_presence` source treats online/idle Discord status only as a community-activity proxy, not proof of Starblast gameplay. `starblast_activity` requires a visible Discord activity named Starblast; `none` disables active-only campaigns. No Discord-to-game identity mapping is inferred from usernames.
