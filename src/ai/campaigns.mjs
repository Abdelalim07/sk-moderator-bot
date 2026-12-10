import { createHash } from 'node:crypto';

const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_CONCURRENCY = 2;
const MAX_ROLE_TARGETS = 5;

function values(collection) {
  if (collection?.values) return [...collection.values()];
  return Array.isArray(collection) ? collection : [];
}

export function normalizeCampaignRoleName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[\u200b-\u200f\uFEFF]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export async function normalizeRoleCampaignArguments(guild, args) {
  const requestedNames = Array.isArray(args.role_names)
    ? args.role_names.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  const requestedIds = Array.isArray(args.roleIds)
    ? args.roleIds.map(value => String(value || '').trim()).filter(Boolean)
    : [];

  if (requestedNames.length + requestedIds.length < 1 || requestedNames.length + requestedIds.length > MAX_ROLE_TARGETS) {
    throw new Error('Choose between one and five exact roles for this campaign.');
  }

  let fetchedRoles;
  try {
    fetchedRoles = typeof guild.roles?.fetch === 'function'
      ? await guild.roles.fetch()
      : null;
  } catch {
    throw new Error('SK Moderator could not retrieve the current server roles. No messages were sent.');
  }
  const roles = values(fetchedRoles || guild.roles?.cache);
  const selected = new Map();

  for (const id of requestedIds) {
    const role = roles.find(item => String(item.id) === id);
    if (!role || String(role.id) === String(guild.id)) {
      throw new Error('A mentioned role is no longer available in this server. No messages were sent.');
    }
    selected.set(String(role.id), role);
  }

  for (const requested of requestedNames) {
    const normalized = normalizeCampaignRoleName(requested);
    if (!normalized) throw new Error('A campaign role name is empty or invalid.');
    const matches = roles.filter(role => normalizeCampaignRoleName(role.name) === normalized && String(role.id) !== String(guild.id));
    if (matches.length > 1) {
      const explicitlyMentionedMatches = matches.filter(role => selected.has(String(role.id)));
      if (explicitlyMentionedMatches.length > 0) continue;
      throw new Error('AMBIGUOUS_ROLE: more than one server role is named "' + requested.slice(0, 80) + '". Use the exact role mention to disambiguate.');
    }
    if (!matches.length) {
      throw new Error('No exact server role named "' + requested.slice(0, 80) + '" exists. No messages were sent.');
    }
    selected.set(String(matches[0].id), matches[0]);
  }

  if (!selected.size || selected.size > MAX_ROLE_TARGETS) {
    throw new Error('Choose between one and five exact roles for this campaign.');
  }

  const roleList = [...selected.values()];
  return {
    roleIds: roleList.map(role => String(role.id)),
    roleNames: roleList.map(role => String(role.name || 'Unknown role').slice(0, 100))
  };
}

function roleMembership(member, roleIds) {
  const cache = member?.roles?.cache;
  if (cache?.has) return roleIds.some(id => cache.has(id));
  const ids = Array.isArray(cache) ? cache.map(item => String(item?.id ?? item)) : [];
  return roleIds.some(id => ids.includes(String(id)));
}

function memberActivity(member, fallback) {
  const presence = member?.presence;
  const status = String(presence?.status || '').toLowerCase();
  const activities = Array.isArray(presence?.activities) ? presence.activities : [];
  const starblastActivity = activities.some(activity => /starblast(?:\.io)?/iu.test(String(activity?.name || '')));

  if (fallback === 'starblast_activity') return status === 'online' && starblastActivity;
  if (fallback === 'discord_presence') return status === 'online' || status === 'idle';
  return false;
}

function classifyActivitySource(fallback, activeOnly) {
  if (!activeOnly) return 'role_membership_only';
  if (fallback === 'starblast_activity') return 'discord_starblast_activity';
  return 'discord_presence_online_idle_proxy';
}

function personalizeContent(message, memberId, enabled) {
  const prefix = enabled ? 'Hey <@' + memberId + '>!\n\n' : '';
  return prefix + message;
}

function retryAfterMilliseconds(error) {
  const directMilliseconds = Number(error?.timeToReset);
  if (Number.isFinite(directMilliseconds) && directMilliseconds > 0) return directMilliseconds;
  const seconds = Number(error?.retryAfter ?? error?.data?.retry_after ?? error?.rawError?.retry_after);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

async function sendWithBoundedRateLimitRetry(user, payload) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await user.send(payload);
    } catch (error) {
      const isRateLimited = Number(error?.status) === 429 || Number(error?.code) === 429 ||
        /rate.?limit|too many requests/iu.test(String(error?.message || ''));
      const delayMs = retryAfterMilliseconds(error);
      if (!isRateLimited || attempt > 0 || !delayMs || delayMs > 5000) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.ceil(delayMs)));
    }
  }
  throw new Error('Discord rate-limit retry limit reached.');
}

export async function executeRoleDMCampaign({
  guild,
  actorId,
  args,
  db,
  activeFallback = 'discord_presence',
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxRecipients = 500,
  concurrency = DEFAULT_CONCURRENCY
}) {
  if (!['discord_presence', 'starblast_activity', 'none'].includes(activeFallback)) {
    throw new Error('The active-member fallback is misconfigured. No messages were sent.');
  }
  const activeOnly = args.activeOnly === true;
  if (activeOnly && activeFallback === 'none') {
    throw new Error('Active-only targeting is disabled: no verified activity source or configured fallback is available. No messages were sent.');
  }

  const content = String(args.content || '').replace(/\u0000/gu, '').trim();
  if (!content || content.length > 1700) throw new Error('Campaign message must contain 1–1700 characters.');
  if (!db?.beginDMCampaign || !db?.completeDMCampaign || typeof db.audit !== 'function') {
    throw new Error('Campaign idempotency or audit storage is unavailable. No messages were sent.');
  }

  const roleIds = [...new Set((args.roleIds || []).map(String))].sort();
  const roleNames = Array.isArray(args.roleNames) ? args.roleNames.map(String) : [];
  if (!roleIds.length || roleIds.length > MAX_ROLE_TARGETS || roleNames.length !== roleIds.length) {
    throw new Error('Campaign role selection is invalid. No messages were sent.');
  }

  let fetchedMembers;
  try {
    fetchedMembers = await guild.members.fetch({ force: true, withPresences: true });
  } catch {
    throw new Error('SK Moderator could not fetch the complete current server member list with presence data. No messages were sent.');
  }
  if (!fetchedMembers || (!fetchedMembers.values && !Array.isArray(fetchedMembers))) {
    throw new Error('Discord did not return a complete member collection. No messages were sent.');
  }

  const matched = [];
  const seenMemberIds = new Set();
  for (const member of values(fetchedMembers)) {
    if (!roleMembership(member, roleIds)) continue;
    const memberId = String(member?.id || '');
    if (memberId && seenMemberIds.has(memberId)) continue;
    if (memberId) seenMemberIds.add(memberId);
    matched.push(member);
  }
  let botSkipped = 0;
  let invalidSkipped = 0;
  let inactiveSkipped = 0;
  const eligible = [];

  for (const member of matched) {
    if (!member?.id || !member.user || typeof member.user.send !== 'function') {
      invalidSkipped += 1;
      continue;
    }
    if (member.user.bot) {
      botSkipped += 1;
      continue;
    }
    if (activeOnly && !memberActivity(member, activeFallback)) {
      inactiveSkipped += 1;
      continue;
    }
    eligible.push(member);
  }

  if (eligible.length > maxRecipients) {
    throw new Error('This role-targeted campaign matches ' + eligible.length + ' eligible members, above the configured safety cap of ' + maxRecipients + '. Narrow the role audience or raise SK_AI_DM_CAMPAIGN_MAX_RECIPIENTS deliberately. No messages were sent.');
  }

  const activitySource = classifyActivitySource(activeFallback, activeOnly);
  const scopeKey = hash(JSON.stringify({
    guildId: String(guild.id),
    roleIds,
    activeOnly,
    activitySource
  }));
  const campaignKey = hash(JSON.stringify({
    scopeKey,
    actorId: String(actorId),
    content,
    personalizeMention: args.personalizeMention === true
  }));

  const reservation = db.beginDMCampaign({
    campaignKey,
    scopeKey,
    guildId: String(guild.id),
    actorId: String(actorId),
    roleNames,
    activitySource,
    cooldownMs
  });

  if (reservation?.status !== 'created') {
    return {
      status: reservation?.status || 'blocked',
      campaignKey,
      message: reservation?.status === 'cooldown'
        ? 'A recent campaign already targeted these roles. No duplicate DMs were sent.'
        : 'This campaign was already started or completed. No duplicate DMs were sent.',
      sent: Number(reservation?.sentCount || 0),
      skipped: Number(reservation?.skippedCount || 0),
      failed: Number(reservation?.failedCount || 0),
      matchedMembers: matched.length,
      eligibleRecipients: eligible.length,
      activitySource
    };
  }

  let cursor = 0;
  let sent = 0;
  let failed = 0;
  let dmUnavailable = 0;
  let rateLimitedFailures = 0;
  let otherFailures = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || DEFAULT_CONCURRENCY, DEFAULT_CONCURRENCY, eligible.length || 1));

  async function worker() {
    while (cursor < eligible.length) {
      const member = eligible[cursor++];
      try {
        const dm = await sendWithBoundedRateLimitRetry(member.user, {
          content: personalizeContent(content, member.id, args.personalizeMention === true),
          allowedMentions: {
            parse: [],
            users: args.personalizeMention === true ? [String(member.id)] : [],
            roles: [],
            repliedUser: false
          }
        });
        if (!dm?.id) throw new Error('Discord did not confirm a sent DM message ID.');
        sent += 1;
      } catch (error) {
        failed += 1;
        if (String(error?.code || '') === '50007') dmUnavailable += 1;
        else if (Number(error?.status || error?.code) === 429 || /rate.?limit|too many requests/iu.test(String(error?.message || ''))) rateLimitedFailures += 1;
        else otherFailures += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const skipped = botSkipped + invalidSkipped + inactiveSkipped;
  const aggregate = {
    sent,
    skipped,
    failed,
    matchedMembers: matched.length,
    eligibleRecipients: eligible.length,
    botSkipped,
    inactiveSkipped,
    invalidSkipped,
    dmUnavailable,
    rateLimitedFailures,
    otherFailures,
    activitySource
  };
  const completedStatus = failed === 0 ? 'completed' : sent > 0 ? 'partial' : 'failed';

  try {
    db.completeDMCampaign({ campaignKey, status: completedStatus, ...aggregate });
  } catch {
    return {
      status: 'persistence_failed',
      campaignKey,
      message: 'DM delivery finished, but the campaign outcome could not be persisted. Treat delivery as complete and do not retry it.',
      ...aggregate,
      activityNote: activitySource === 'discord_presence_online_idle_proxy'
        ? 'Online/idle Discord presence is a community-activity proxy, not proof of a live Starblast session. No authoritative Discord-to-game identity mapping exists.'
        : undefined
    };
  }

  try {
    db.audit({
      guildId: guild.id,
      actorId,
      action: 'send_role_dm_campaign',
      status: completedStatus,
      details: {
        campaignId: campaignKey.slice(0, 16),
        roles: roleNames,
        activeOnly,
        activitySource,
        authorizationMode: String(actorId) === String(guild.ownerId) ? 'guild_owner_direct' : 'administrator_confirmed',
        ...aggregate
      }
    });
  } catch {
    return {
      status: 'audit_failed',
      campaignKey,
      message: 'DM delivery and campaign counts were saved, but the audit entry could not be written. Treat the campaign as complete and do not retry it.',
      ...aggregate,
      activityNote: activitySource === 'discord_presence_online_idle_proxy'
        ? 'Online/idle Discord presence is a community-activity proxy, not proof of a live Starblast session. No authoritative Discord-to-game identity mapping exists.'
        : undefined
    };
  }

  return {
    status: completedStatus,
    campaignKey,
    message: 'Role-targeted DM campaign finished.',
    ...aggregate,
    activityNote: activitySource === 'discord_presence_online_idle_proxy'
      ? 'Active-only used online/idle Discord presence as a community-activity proxy; this does not prove the member was in a live Starblast session. The existing Fleet/tracker data has no authoritative Discord-to-game identity mapping.'
      : activitySource === 'discord_starblast_activity'
        ? 'Active-only required a Discord activity whose name identifies Starblast; members without that visible activity were excluded.'
        : 'No activity filter was applied; all non-bot members in the selected roles were eligible.'
  };
}

export async function inferRoleDMCampaignIntent({ guild, prompt, discordMentions = {} }) {
  const text = String(prompt || '').normalize('NFKC').trim();
  if (!text) return null;

  const sendIntent = /\b(?:dm|dms|direct\s+messages?|send\s+(?:a\s+)?(?:msg|message)|message|notify|ping)\b|(?:ابعت|ابعث|ارسل|أرسل|رسالة|رساله|خاص|نبه|بلغ)/iu.test(text);
  const groupIntent = /\b(?:all|everyone|everybody|each|members?|players?|people|those\s+members)\b|(?:كل|جميع|الأعضاء|الاعضاء|اللاعبين|الناس)/iu.test(text);
  if (!sendIntent || !groupIntent) return null;

  let fetchedRoles;
  try {
    fetchedRoles = typeof guild.roles?.fetch === 'function' ? await guild.roles.fetch() : null;
  } catch {
    throw new Error('SK Moderator could not read current server roles. No role-targeted DM campaign was started.');
  }
  const roles = values(fetchedRoles || guild.roles?.cache);
  const normalizedPrompt = ' ' + normalizeCampaignRoleName(text) + ' ';
  const selected = new Map();

  for (const mentioned of Array.isArray(discordMentions.roles) ? discordMentions.roles : []) {
    const role = roles.find(item => String(item.id) === String(mentioned.id));
    if (role && String(role.id) !== String(guild.id)) selected.set(String(role.id), role);
  }
  const namedRoleMatches = roles
    .map(role => ({ role, normalizedName: normalizeCampaignRoleName(role?.name) }))
    .filter(item => item.role?.id && String(item.role.id) !== String(guild.id) && item.normalizedName && normalizedPrompt.includes(' ' + item.normalizedName + ' '))
    .sort((left, right) => right.normalizedName.length - left.normalizedName.length);
  const explicitlyMentionedRoleNames = new Set([...selected.values()].map(role => normalizeCampaignRoleName(role.name)));
  for (const candidate of namedRoleMatches) {
    if (explicitlyMentionedRoleNames.has(candidate.normalizedName) && !selected.has(String(candidate.role.id))) continue;
    const explicitRoleLabel = normalizedPrompt.includes(' ' + candidate.normalizedName + ' role ') ||
      normalizedPrompt.includes(' ' + candidate.normalizedName + ' roles ');
    const shadowedByLongerRole = namedRoleMatches.some(other =>
      other.normalizedName.length > candidate.normalizedName.length &&
      (other.normalizedName.startsWith(candidate.normalizedName + ' ') ||
        other.normalizedName.endsWith(' ' + candidate.normalizedName) ||
        other.normalizedName.includes(' ' + candidate.normalizedName + ' '))
    );
    if (shadowedByLongerRole && !explicitRoleLabel) continue;
    selected.set(String(candidate.role.id), candidate.role);
  }
  if (!selected.size) return null;
  if (selected.size > MAX_ROLE_TARGETS) {
    throw new Error('This request names more than five roles. Narrow the campaign audience; no messages were sent.');
  }

  const activityOnly = /\b(?:active|online|currently\s+playing|playing\s+now)\b|(?:نشط|نشطه|نشطين|اونلاين|متصلين|بيتلعبوا|يلعبون)/iu.test(text);
  const personalizeMention = /\bmention\b|(?:منشن|اعمل\s+منشن|مع\s+منشن)/iu.test(text);
  const isArabic = /[\u0600-\u06ff]/u.test(text);
  const purposeMatch = text.match(/\b(?:to\s+tell\s+them(?:\s+to)?|tell\s+them(?:\s+to)?|remind\s+them(?:\s+to)?|ask\s+them(?:\s+to)?|about)\s+([^.;\n]+?)(?=\s+(?:and\s+)?make\s+(?:the\s+)?(?:msg|message)|$|[.!?])/iu);
  const purpose = purposeMatch?.[1]?.trim().replace(/\b(?:make it|make the msg|make the message|decorated|with mention|and mention)\b/giu, '').trim();
  const hasSurvivalContext = /survival/iu.test(text);

  let message;
  if (isArabic) {
    const objective = purpose || (hasSurvivalContext ? 'خليك نشيط ومستعد لمباراة Survival القادمة' : 'خليك جاهز وتابع إعلانات السيرفر');
    message = [
      '🌌 ═════════════════════ 🌌',
      '',
      '👑 SHADOW KINGS',
      '⚔️ COMMUNITY ALERT ⚔️',
      '',
      '📢 عندنا فعالية قريبة، ومحتاجين الكل يكون مستعد!',
      '🔥 ' + objective,
      '🛡️ تابع الإعلانات وخليك متواصل مع فريقك.',
      '',
      '👑 مملكة واحدة. فريق واحد. 👑',
      '',
      '🌌 ═════════════════════ 🌌'
    ].join('\n');
  } else {
    const objective = purpose
      ? (purpose[0].toLocaleLowerCase('en-US') + purpose.slice(1)).replace(/[.!?]+$/u, '')
      : hasSurvivalContext ? 'stay active and get ready for the next Survival match' : 'stay ready and keep an eye on server announcements';
    message = [
      '🌌 ═════════════════════ 🌌',
      '',
      '👑 SHADOW KINGS',
      '⚔️ COMMUNITY ALERT ⚔️',
      '',
      '📢 A new community event is approaching!',
      '🔥 ' + (purpose ? objective[0].toLocaleUpperCase('en-US') + objective.slice(1) + '.' : objective[0].toLocaleUpperCase('en-US') + objective.slice(1) + '.'),
      '🛡️ Stay connected with your team and keep an eye on announcements.',
      '',
      '👑 ONE KINGDOM. ONE TEAM. 👑',
      '',
      '🌌 ═════════════════════ 🌌'
    ].join('\n');
  }

  return {
    role_names: [...selected.values()].map(role => String(role.name)),
    active_only: activityOnly,
    message,
    personalize_mention: personalizeMention
  };
}
