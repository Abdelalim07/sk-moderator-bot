import { Client, AttachmentBuilder, SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, ComponentType, ChannelType, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getState, guildConfig, persist, addLog, dataRoot, closeStateStore } from './storage.mjs';
import { startTracker } from './tracker.mjs';
import { normalizePlayerName, isValidTrackerName, extractVerifiedGameLink } from './tracker-core.mjs';
import { isModerator, isAdmin, isCommandAllowed, hasTimeoutPermission, targetSafetyError, sendBanNoticeThenBan, sendSafeDM, friendlyDiscordError } from './policy.mjs';
import { parseCommand, addCustomAlias, removeCustomAlias } from './command-parser.mjs';
import { parseBanCommandArguments } from './ban-args.mjs';
import { createCommunityManager, formatVoiceDuration } from './community.mjs';
import { parseDuration, parseDurationPrefix, extractDuration, parseTimeoutCommand, timeoutExpiryTimestamp } from './duration.mjs';
import { parsePurgeArguments, purgeMessages, MAX_PURGE_COUNT } from './purge.mjs';
import { createBotPrefixInvocation } from './invocation.mjs';
import { scheduleResponseCleanup } from './response-cleanup.mjs';
import { buildAllowedMentions, parseAnnouncementArgs, mentionIdsFromText, mentionableToken } from './announcement.mjs';
import { isDuelAuthorized, grantDuelAccess, revokeDuelAccess, listDuelAccess } from './duel-access.mjs';
import { hostFleetDuel, resolveDuelPreset, canonicalDuelPreset, parseDuelHostArgs } from './fleet-duel.mjs';
import { recordTiming, incrementCounter } from './performance.mjs';
import { deferInteraction, replyToInteraction } from './interaction-response.mjs';
import { parseRoleOperations, resolveRoleOperations, roleHierarchyError, applyRoleOperations, summarizeRoleResults, withRoleMutationLock } from './role-management.mjs';
import { createAIAssistant, isAIEnabled } from '../src/ai/index.mjs';
import { getAIConfig } from '../src/ai/config.mjs';
import { createBotOwnerAuthority } from './bot-owner.mjs';
import { createDiscordClientOptions } from './client-options.mjs';
import { THEME, statusTypeFromColor } from './embed-theme.mjs';
import { statusEmbed, overviewHelpEmbed, categoryHelpEmbed, commandHelpEmbed, shadowKingsTagEmbed, banNoticeEmbed, truncateText } from './embed-factory.mjs';
import { isTagRequest, SHADOW_KINGS_TAG } from './tag-trigger.mjs';

const aliases = {
  help: ['help', 'مساعدة'], ban: ['ban', 'حظر', 'باند'], unban: ['unban'], kick: ['kick', 'طرد'],
  mute: ['mute', 'timeout', 'اسكات'], unmute: ['unmute'], warn: ['warn', 'تحذير'], warnings: ['warnings', 'تحذيرات'],
  removewarn: ['removewarn', 'unwarn', 'حذف-تحذير', 'ازالة-تحذير'], clear: ['clear', 'مسح'], lock: ['lock', 'قفل'],
  unlock: ['unlock', 'فتح'], slowmode: ['slowmode', 'بطء'], nick: ['nick', 'اسم'], role: ['role', 'give', 'رتبة'],
  move: ['move', 'نقل'], track: ['track', 'تتبع'], tracklist: ['tracklist'], untrack: ['untrack', 'stoptrack', 'removetrack'], trackchannel: ['trackchannel'], logs: ['logs', 'auditlogs'], logchannel: ['logchannel'],
  newgamedetect: ['newgamedetect', 'newdetect', 'كشف-لعبة'], purge: ['purge', 'prune'], leaderboard: ['leaderboard', 'lb'], remindme: ['remindme', 'remind'], afk: ['afk'],
  prefix: ['prefix', 'بادئة'], alias: ['alias', 'اختصار'], memory: ['memory', 'memories', 'ذاكرة'],
  announce: ['announce', 'broadcast', 'اعلان'], duel: ['duel'], ping: ['ping', 'بنغ'], 'ai-access': ['ai-access', 'aiaccess', 'ذكاء-صلاحيات']
};
const commandMap = new Map(Object.entries(aliases).flatMap(([name, values]) => values.map(value => [value, name])));
const purgeCountOption = option => option.setName('count').setDescription('Number of messages to delete (1-1,000)').setMinValue(1).setMaxValue(1000);
const purgeSlashCommand = new SlashCommandBuilder().setName('purge').setDescription('Delete up to 1,000 messages from this channel')
  .addSubcommand(sub => sub.setName('any').setDescription('Delete any messages').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('user').setDescription('Delete messages from one member').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('match').setDescription('Delete messages containing text').addStringOption(option => option.setName('text').setDescription('Text to find').setRequired(true).setMaxLength(200)).addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('not').setDescription('Delete messages not containing text').addStringOption(option => option.setName('text').setDescription('Text to exclude').setRequired(true).setMaxLength(200)).addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('startswith').setDescription('Delete messages starting with text').addStringOption(option => option.setName('text').setDescription('Starting text').setRequired(true).setMaxLength(200)).addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('endswith').setDescription('Delete messages ending with text').addStringOption(option => option.setName('text').setDescription('Ending text').setRequired(true).setMaxLength(200)).addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('links').setDescription('Delete messages containing links').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('invites').setDescription('Delete Discord invite links').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('images').setDescription('Delete messages with images').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('mentions').setDescription('Delete messages containing mentions').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('embeds').setDescription('Delete messages containing embeds').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('bots').setDescription('Delete messages sent by bots').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('humans').setDescription('Delete messages sent by humans').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('text').setDescription('Delete plain text messages').addIntegerOption(purgeCountOption))
  .addSubcommand(sub => sub.setName('after').setDescription('Delete messages after a message ID or link').addStringOption(option => option.setName('target').setDescription('Message ID or Discord message link').setRequired(true)).addIntegerOption(purgeCountOption));
const buildNewGameDetectSlash = name => new SlashCommandBuilder().setName(name).setDescription('Configure new-game alerts, including optional mentions')
  .addBooleanOption(option => option.setName('enabled').setDescription('Enable or disable detection').setRequired(true))
  .addStringOption(option => option.setName('destination').setDescription('Where new-game alerts are delivered').addChoices({ name: 'Channel', value: 'channel' }, { name: 'DM', value: 'dm' }, { name: 'Both', value: 'both' }))
  .addChannelOption(option => option.setName('channel').setDescription('Text channel for new-game alerts').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addUserOption(option => option.setName('recipient').setDescription('Member who receives new-game DMs'))
  .addStringOption(option => option.setName('ping').setDescription('Optional @here or @everyone ping').addChoices({ name: 'No ping', value: 'none' }, { name: '@here', value: '@here' }, { name: '@everyone', value: '@everyone' }));

const slashCommands = [
  new SlashCommandBuilder().setName('help').setDescription('Browse commands or inspect one command').addStringOption(option => option.setName('command').setDescription('Command to inspect')),
  new SlashCommandBuilder().setName('ping').setDescription('Show live Discord gateway ping and bot response time'),
  new SlashCommandBuilder().setName('ban').setDescription('Ban a member').addUserOption(option => option.setName('user').setDescription('Member to ban').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')).addStringOption(option => option.setName('dm_message').setDescription('Optional custom DM sent after the ban').setMaxLength(1800).setMinLength(1)),
  new SlashCommandBuilder().setName('unban').setDescription('Unban a user ID').addStringOption(option => option.setName('user_id').setDescription('User ID').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('kick').setDescription('Kick a member').addUserOption(option => option.setName('user').setDescription('Member to kick').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('mute').setDescription('Timeout a member').addUserOption(option => option.setName('user').setDescription('Member to mute').setRequired(true)).addStringOption(option => option.setName('duration').setDescription('3s, 10m, 2h, 1d, 1w, 1mo, 1y; a bare number means minutes').setMaxLength(40)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('unmute').setDescription('Remove a timeout').addUserOption(option => option.setName('user').setDescription('Member to unmute').setRequired(true)),
  new SlashCommandBuilder().setName('warn').setDescription('Warn a member').addUserOption(option => option.setName('user').setDescription('Member to warn').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason').setRequired(true)),
  new SlashCommandBuilder().setName('warnings').setDescription('Show a member warning history').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)),
  new SlashCommandBuilder().setName('removewarn').setDescription('Remove a warning').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addIntegerOption(option => option.setName('number').setDescription('Warning number').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder().setName('clear').setDescription('Delete recent messages (up to 1,000)').addIntegerOption(option => option.setName('amount').setDescription('1-1,000 messages').setMinValue(1).setMaxValue(1000)),
  purgeSlashCommand,
  new SlashCommandBuilder().setName('lock').setDescription('Lock the current channel'),
  new SlashCommandBuilder().setName('unlock').setDescription('Unlock the current channel'),
  new SlashCommandBuilder().setName('slowmode').setDescription('Set channel slowmode').addStringOption(option => option.setName('duration').setDescription('0 to disable; supports s/m/h/d/w/mo/y (bare number means seconds)').setMaxLength(40)),
  new SlashCommandBuilder().setName('nick').setDescription('Change a member nickname').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addStringOption(option => option.setName('nickname').setDescription('New nickname')),
  new SlashCommandBuilder().setName('role').setDescription('Add, remove or toggle a role').addStringOption(option => option.setName('action').setDescription('Action').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'Toggle', value: 'toggle' })).addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addRoleOption(option => option.setName('role').setDescription('Role').setRequired(true)),
  new SlashCommandBuilder().setName('move').setDescription('Move a member to a voice channel').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addChannelOption(option => option.setName('channel').setDescription('Voice channel').setRequired(true)),
  new SlashCommandBuilder().setName('track').setDescription('Track a player and choose alert destinations').addStringOption(option => option.setName('player').setDescription('Exact in-game player name').setRequired(true)).addStringOption(option => option.setName('duration').setDescription('forever or notification count')).addStringOption(option => option.setName('destination').setDescription('Alert delivery destination').addChoices({ name: 'Channel', value: 'channel' }, { name: 'DM', value: 'dm' }, { name: 'Both', value: 'both' })).addChannelOption(option => option.setName('destination_channel').setDescription('Text channel for alerts').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  new SlashCommandBuilder().setName('tracklist').setDescription('Show active player trackers'),
  new SlashCommandBuilder().setName('untrack').setDescription('Remove a player tracker').addStringOption(option => option.setName('player').setDescription('Exact in-game player name').setRequired(true)),
  new SlashCommandBuilder().setName('trackchannel').setDescription('Set the default player-alert channel; omit to validate the built-in default').addChannelOption(option => option.setName('channel').setDescription('Text channel for default alerts').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  new SlashCommandBuilder().setName('logs').setDescription('Search or export audit logs').addStringOption(option => option.setName('category').setDescription('Log category').addChoices({ name: 'All', value: 'all' }, { name: 'Moderation', value: 'moderation' }, { name: 'Announcements', value: 'announcements' }, { name: 'Duel', value: 'duel' }, { name: 'Tracking', value: 'tracking' }, { name: 'Members', value: 'members' }, { name: 'Messages', value: 'messages' }, { name: 'Avatars', value: 'avatars' })).addStringOption(option => option.setName('search').setDescription('Text to search for')).addBooleanOption(option => option.setName('export').setDescription('Export matching entries as JSON')),
  new SlashCommandBuilder().setName('logchannel').setDescription('Set an audit log destination').addStringOption(option => option.setName('category').setDescription('Log category').setRequired(true).addChoices({ name: 'All', value: 'all' }, { name: 'Moderation', value: 'moderation' }, { name: 'Announcements', value: 'announcements' }, { name: 'Duel', value: 'duel' }, { name: 'Tracking', value: 'tracking' }, { name: 'Members', value: 'members' }, { name: 'Messages', value: 'messages' }, { name: 'Avatars', value: 'avatars' })).addChannelOption(option => option.setName('channel').setDescription('Text channel; omit to disable the category').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  buildNewGameDetectSlash('newgamedetect'),
  buildNewGameDetectSlash('newdetect'),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Show chat-message or voice-time rankings')
    .addStringOption(option => option.setName('type').setDescription('Leaderboard type').setRequired(true).addChoices({ name: 'Top chat messages', value: 'chat' }, { name: 'Top voice time', value: 'voice' }))
    .addStringOption(option => option.setName('period').setDescription('Time period').setRequired(true).addChoices({ name: 'Day', value: 'day' }, { name: 'Week', value: 'week' }, { name: 'Month', value: 'month' }, { name: 'Year', value: 'year' }))
    .addIntegerOption(option => option.setName('count').setDescription('Number of positions (1-25)').setMinValue(1).setMaxValue(25)),
  new SlashCommandBuilder().setName('remindme').setDescription('Set a personal reminder')
    .addStringOption(option => option.setName('time').setDescription('Examples: 10m, 2h, 1d, 1w, 1mo, 1y').setRequired(true).setMaxLength(40))
    .addStringOption(option => option.setName('reminder').setDescription('What should I remind you about?').setRequired(true).setMaxLength(500)),
  new SlashCommandBuilder().setName('afk').setDescription('Set or clear your AFK status')
    .addStringOption(option => option.setName('reason').setDescription('Optional AFK reason; use off to clear').setMaxLength(300)),
  new SlashCommandBuilder().setName('prefix').setDescription('Change the server command prefix').addStringOption(option => option.setName('value').setDescription('One or more prefix characters').setRequired(true).setMinLength(1).setMaxLength(3)),
  new SlashCommandBuilder().setName('alias').setDescription('Add or remove a command alias').addStringOption(option => option.setName('command').setDescription('Command name').setRequired(true)).addStringOption(option => option.setName('alias').setDescription('Alias text').setRequired(true)).addStringOption(option => option.setName('action').setDescription('Add or remove').addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' })),
  new SlashCommandBuilder().setName('announce').setDescription('Send an administrator announcement').addStringOption(option => option.setName('destination').setDescription('Delivery destination').setRequired(true).addChoices({ name: 'Channel', value: 'channel' }, { name: 'Direct message', value: 'dm' })).addStringOption(option => option.setName('message').setDescription('Announcement text').setRequired(true).setMaxLength(2000)).addChannelOption(option => option.setName('channel').setDescription('Destination text channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addUserOption(option => option.setName('recipient').setDescription('DM recipient')).addMentionableOption(option => option.setName('mention').setDescription('Optional user or role to mention')).addBooleanOption(option => option.setName('mass_mentions').setDescription('Explicitly allow @here and @everyone')),
  new SlashCommandBuilder().setName('duel').setDescription('Host SK Fleet Duel regions from Discord')
    .addSubcommand(sub => sub.setName('host').setDescription('Host an SK Fleet Duel region').addStringOption(option => option.setName('room').setDescription('Public Fleet Duel region').setRequired(true).addChoices({ name: 'EU · Europe', value: 'EU-1' }, { name: 'US · America', value: 'NA-1' }, { name: 'Asia', value: 'AS-1' })).addStringOption(option => option.setName('channel_name').setDescription('Custom private room name').setMaxLength(64)))
    .addSubcommand(sub => sub.setName('info').setDescription('Show available Duel presets'))
    .addSubcommandGroup(group => group.setName('access').setDescription('Owner-managed Duel hosting permissions')
      .addSubcommand(sub => sub.setName('grant').setDescription('Grant a user or role permission to host').addMentionableOption(option => option.setName('target').setDescription('User or role').setRequired(true)))
      .addSubcommand(sub => sub.setName('revoke').setDescription('Revoke a user or role hosting permission').addMentionableOption(option => option.setName('target').setDescription('User or role').setRequired(true)))
      .addSubcommand(sub => sub.setName('list').setDescription('List authorized Duel hosts'))),
  ...(isAIEnabled() ? [
    new SlashCommandBuilder().setName('ai').setDescription('Ask the SK AI Assistant').addStringOption(option => option.setName('prompt').setDescription('Your question or task').setRequired(true).setMaxLength(3500)),
    new SlashCommandBuilder().setName('memory').setDescription('Manage persistent shared SK server memory')
      .addSubcommand(sub => sub.setName('list').setDescription('Show saved memory items privately').addStringOption(option => option.setName('query').setDescription('Optional search filter').setMaxLength(80)))
      .addSubcommand(sub => sub.setName('add').setDescription('Add a memory item').addStringOption(option => option.setName('key').setDescription('Unique key, for example server-rule').setRequired(true).setMinLength(2).setMaxLength(64)).addStringOption(option => option.setName('content').setDescription('Memory content').setRequired(true).setMinLength(5).setMaxLength(1000)))
      .addSubcommand(sub => sub.setName('edit').setDescription('Edit an existing memory item').addStringOption(option => option.setName('key').setDescription('Existing memory key').setRequired(true).setMinLength(2).setMaxLength(64)).addStringOption(option => option.setName('content').setDescription('Replacement memory content').setRequired(true).setMinLength(5).setMaxLength(1000)))
      .addSubcommand(sub => sub.setName('remove').setDescription('Remove a memory item').addStringOption(option => option.setName('key').setDescription('Existing memory key').setRequired(true).setMinLength(2).setMaxLength(64))),
    new SlashCommandBuilder().setName('ai-settings').setDescription('Administrator-only SK AI instructions').addStringOption(option => option.setName('instructions').setDescription('Replace this server AI instruction set').setRequired(true).setMaxLength(3000)),
    new SlashCommandBuilder().setName('ai-access').setDescription('Manage who may use SK AI').addStringOption(option => option.setName('action').setDescription('Access action').setRequired(true).addChoices({ name: 'Add member', value: 'add' }, { name: 'Remove member', value: 'remove' }, { name: 'List members', value: 'list' }, { name: 'Turn AI on', value: 'on' }, { name: 'Turn AI off', value: 'off' })).addUserOption(option => option.setName('user').setDescription('Member to add or remove')),
    new SlashCommandBuilder().setName('ai-doctor').setDescription('Owner-only live checks for LLM, Search, Discord, Fleet and SQLite')
  ] : []),
].map(command => command.toJSON());
const parse = (message, config) => parseCommand(message.content, config, aliases);
const embed = (title, description, color = THEME.primary, client = null, fields = []) =>
  statusEmbed(statusTypeFromColor(color), title, description, { client, fields });

async function reply(message, title, description, color = THEME.primary, fields = []) {
  const detailLines = (Array.isArray(fields) ? fields : []).map(field =>
    '**' + String(field.name || 'Details') + ':** ' + String(field.value || '—')
  );
  const compactText = truncateText(
    [title, description, ...detailLines].filter(Boolean).join('\n\n')
      .replace(/@everyone/giu, '@\u200beveryone')
      .replace(/@here/giu, '@\u200bhere'),
    1900
  );
  const canEmbed = await hasEmbedLinksPermission(message);
  const payload = canEmbed
    ? { embeds: [embed(title, description, color, message.client, fields)] }
    : { content: compactText };
  payload.allowedMentions = { parse: [] };

  try {
    return await message.reply(payload);
  } catch {
    if (message.commandName) {
      return message.reply({ content: compactText, allowedMentions: { parse: [] } }).catch(() => null);
    }
    return message.channel?.send?.({ ...payload, content: payload.content || undefined }).catch(() => null);
  }
}

async function replyTransient(message, title, description, color = THEME.success, fields = [], { delayMs = 5_000, deleteInvocation = false } = {}) {
  const sent = await reply(message, title, description, color, fields);
  scheduleResponseCleanup({ message, sent, delayMs, deleteInvocation });
  return sent;
}

async function sendShadowKingsTag(message) {
  const plainText = [
    '👑 SHADOW KINGS • OFFICIAL CLAN TAG',
    'Copy and paste this exact tag:',
    '```',
    SHADOW_KINGS_TAG,
    '```',
  ].join('\n\n');
  const canEmbed = await hasEmbedLinksPermission(message);
  const payload = canEmbed
    ? { embeds: [shadowKingsTagEmbed(message.client)], allowedMentions: { parse: [] } }
    : { content: plainText, allowedMentions: { parse: [] } };

  try {
    return await message.reply(payload);
  } catch {
    return message.channel?.send?.(payload).catch(() => null);
  }
}

const HELP_GROUPS = [
  {
    key: 'moderation', label: 'Moderation', access: 'Staff',
    commands: ['ban', 'unban', 'kick', 'mute', 'unmute', 'warn', 'warnings', 'removewarn'],
  },
  {
    key: 'members', label: 'Members & Channels', access: 'Staff',
    commands: ['clear', 'purge', 'lock', 'unlock', 'slowmode', 'nick', 'role', 'move'],
  },
  {
    key: 'tools', label: 'SK Tools', access: 'Public / Mixed',
    commands: ['track', 'tracklist', 'untrack', 'trackchannel', 'duel', 'ping', 'ai-access', 'leaderboard', 'remindme', 'afk'],
  },
  {
    key: 'admin', label: 'Administration', access: 'Admin',
    commands: ['announce', 'logs', 'logchannel', 'prefix', 'alias', 'newgamedetect', 'memory'],
  },
];

const commandHelp = {
  help: { summary: 'Open the command directory or inspect one command.', usage: 'help [command]', access: 'Everyone', example: '!help role' },
  ping: { summary: 'Show the live Discord WebSocket heartbeat ping and this command handler response time.', usage: 'ping', access: 'Everyone', example: '!ping' },
  memory: { summary: 'Privately list, add, edit or remove persistent shared server memory.', usage: 'memory <list|add|edit|remove> [key] [content]', access: 'Server Administrator', example: '!memory list' },
  ban: { summary: 'Ban a server member and optionally send a custom DM notice.', usage: 'ban @user [reason] [--dm "message"]', access: 'Moderator; hierarchy enforced', example: '!ban @user repeated spam --dm "You were banned for repeated spam."' },
  unban: { summary: 'Remove a ban using the Discord user ID.', usage: 'unban <user-id> [reason]', access: 'Moderator', example: '!unban 123456789012345678 appeal accepted' },
  kick: { summary: 'Remove a member from the server.', usage: 'kick @user [reason]', access: 'Moderator; hierarchy enforced', example: '!kick @user disruption' },
  mute: { summary: 'Apply a Discord timeout using s, m, h, d, w, mo or y. A bare number means minutes.', usage: 'mute @user <duration> [reason]', access: 'Moderator; hierarchy enforced', example: '!mute @user 3s spamming' },
  unmute: { summary: 'Remove an active timeout.', usage: 'unmute @user', access: 'Moderator; hierarchy enforced', example: '!unmute @user' },
  warn: { summary: 'Persist a warning and attempt a DM notice.', usage: 'warn @user <reason>', access: 'Moderator', example: '!warn @user Keep chat respectful' },
  warnings: { summary: 'Show a member warning history.', usage: 'warnings @user', access: 'Moderator', example: '!warnings @user' },
  removewarn: { summary: 'Remove one numbered warning.', usage: 'removewarn @user <number>', access: 'Moderator', example: '!removewarn @user 2' },
  clear: { summary: 'Delete up to 1,000 recent messages.', usage: 'clear <1-1000> | clear msg <1-1000>', access: 'Moderator', example: '!clear 1000' },
  lock: { summary: 'Disable sending messages in the current channel.', usage: 'lock', access: 'Moderator', example: '!lock' },
  unlock: { summary: 'Restore sending messages in the current channel.', usage: 'unlock', access: 'Moderator', example: '!unlock' },
  slowmode: { summary: 'Set channel slowmode using s, m, h, d, w, mo or y. A bare number means seconds; 0 disables slowmode.', usage: 'slowmode <duration>', access: 'Moderator', example: '!slowmode 5s' },
  nick: { summary: 'Change or clear a member nickname.', usage: 'nick @user [new name]', access: 'Moderator; hierarchy enforced', example: '!nick @user Pilot' },
  role: { summary: 'Apply a batch of add, remove and toggle role operations.', usage: 'role @user +Role -Role RoleToToggle', access: 'Moderator or Administrator; bot and actor hierarchy enforced', example: '!role @user +Verified -Muted Veteran' },
  give: { summary: 'Alias for the role command.', usage: 'give @user +Role -Role', access: 'Moderator or Administrator; role policy enforced', example: '!give @user +Verified' },
  move: { summary: 'Move a member to a voice channel.', usage: 'move @user #voice-channel', access: 'Moderator', example: '!move @user #General' },
  track: { summary: 'Track a player and send join alerts to channel, DM or both.', usage: 'track "Player" [forever|count] [channel|dm|both] [#channel]', access: 'Everyone', example: '!track "Pilot" forever both #alerts' },
  tracklist: { summary: 'List active trackers for this server.', usage: 'tracklist', access: 'Everyone', example: '!tracklist' },
  untrack: { summary: 'Remove your trackers for a player; staff can remove all matching trackers.', usage: 'untrack "Player"', access: 'Tracker owner, Moderator or Administrator', example: '!untrack "Pilot"' },
  trackchannel: { summary: 'Set the verified default text channel for player alerts. You may reset it to the built-in channel.', usage: 'trackchannel <#channel|reset>', access: 'Server owner, Administrator or configured Administrator role', example: '!trackchannel #alerts' },
  newgamedetect: { summary: 'Detect newly appearing SK rooms and deliver alerts to a channel, DM or both, with an optional ping.', usage: 'newdetect on|off [channel|dm|both] [#channel] [@user] [@here|@everyone]', access: 'Moderator', example: '!newdetect on channel #new-games @here' },
  purge: { summary: 'Delete up to 1,000 messages using a filter; old messages are deleted individually.', usage: 'purge any|user|match|not|startswith|endswith|links|invites|images|mentions|embeds|bots|humans|text|after [value] [count]', access: 'Moderator', example: '!purge any 1000' },
  leaderboard: { summary: 'Show the top chat message counts or voice time for a calendar period.', usage: 'leaderboard chat|voice day|week|month|year [count]', access: 'Everyone', example: '!leaderboard voice month' },
  remindme: { summary: 'Set a persistent personal reminder that survives bot restarts.', usage: 'remindme <time> <reminder>', access: 'Everyone', example: '!remindme 2h check the Fleet room' },
  afk: { summary: 'Set your AFK status; it clears automatically when you speak again.', usage: 'afk [reason|off]', access: 'Everyone', example: '!afk grabbing food' },
  prefix: { summary: 'Change the server command prefix.', usage: 'prefix <1-3 characters>', access: 'Moderator or Manage Server', example: '!prefix ?' },
  alias: { summary: 'Register or remove a custom alias.', usage: 'alias <command> <alias> [add|remove]', access: 'Moderator or Manage Server', example: '!alias clear Cls add' },
  announce: { summary: 'Send an announcement to a channel or a user DM.', usage: 'announce channel #channel <message> | announce dm @user <message> [--mass]', access: 'Server owner, native Administrator or configured Administrator role', example: '!announce channel #news Server event starts at 8 PM' },
  logs: { summary: 'Search recent structured audit logs or export JSON.', usage: 'logs [category] [search] | logs export [category] [search]', access: 'Administrator', example: '!logs moderation kick' },
  logchannel: { summary: 'Set a category log channel or disable its dedicated destination.', usage: 'logchannel <category> <#channel|off>', access: 'Administrator', example: '!logchannel duel #duel-logs' },
  duel: { summary: 'Host the existing SK Fleet Duel presets and manage owner grants.', usage: 'duel info | duel host <preset> [--channel-name "name"] | duel access grant|revoke|list', access: 'Server owner or owner-authorized user/role', example: '!duel host EU --channel-name "SK Scrim"' },
  'ai-access': { summary: 'Control who may message the SK AI Assistant.', usage: 'ai-access add|remove @user | ai-access list | ai-access on|off', access: 'Server Administrator only', example: '!ai-access add @user' },
};

function configuredHelpGroups(config) {
  return HELP_GROUPS.map(group => {
    const commands = group.commands.filter(name => Object.hasOwn(aliases, name));
    const displayCommands = commands.flatMap(name => {
      const builtIn = name === 'role' && (aliases[name] || []).includes('give') ? ['give'] : [];
      return [name, ...builtIn];
    });
    return { ...group, commands, displayCommands, count: commands.length, countLabel: displayCommands.length };
  });
}

async function hasEmbedLinksPermission(message) {
  if (!message.guild) return true;
  const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
  const permissions = botMember ? message.channel?.permissionsFor?.(botMember) : null;
  return permissions?.has(PermissionFlagsBits.EmbedLinks) === true;
}

function helpPayload(category, config, ownerId, guild, client) {
  const prefix = String(config.prefix || '!');
  const groups = configuredHelpGroups(config);
  const selected = groups.find(group => group.key === category);
  const commandCount = Object.keys(aliases).filter(name => name !== 'help').length;
  const card = selected
    ? categoryHelpEmbed({
        category: selected.label,
        prefix,
        client,
        entries: selected.commands.map(name => {
          const doc = commandHelp[name] || {};
          const configured = Array.isArray(config.aliases?.[name]) ? config.aliases[name] : [];
          const builtIn = (aliases[name] || []).filter(alias => alias !== name);
          const cleanSyntax = String(doc.usage || name).replace(/^[!$?]+/u, '');
          const cleanExample = String(doc.example || cleanSyntax).replace(/^[!$?]+/u, '');
          return {
            name,
            summary: doc.summary || 'Run the ' + name + ' command.',
            usage: cleanSyntax,
            access: doc.access || 'Configured server permissions',
            example: cleanExample,
            aliases: [...new Set([...builtIn, ...configured])],
          };
        }),
      })
    : overviewHelpEmbed({
        prefix,
        commandCount,
        groups,
        client,
      });

  const menu = new StringSelectMenuBuilder()
    .setCustomId('sk-help:' + ownerId)
    .setPlaceholder('Browse command details')
    .addOptions(
      { label: 'Overview', value: 'overview', description: 'Command Center overview' },
      { label: 'Moderation', value: 'moderation', description: 'Member moderation commands' },
      { label: 'Members & Channels', value: 'members', description: 'Channel and member controls' },
      { label: 'SK Tools', value: 'tools', description: 'Tracking, Duel and diagnostics' },
      { label: 'Administration', value: 'admin', description: 'Server settings and audit tools' },
    )
    .setMinValues(1)
    .setMaxValues(1);

  const rows = [new ActionRowBuilder().addComponents(menu)];
  // This URL is already the configured SK server-radar endpoint used by the tracker.
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('SK Server Radar')
      .setStyle(ButtonStyle.Link)
      .setURL('https://sk-serverlist.pages.dev/')
  ));

  return { embeds: [card], components: rows, allowedMentions: { parse: [] } };
}

function attachHelpCollector(sentMessage, ownerId) {
  if (typeof sentMessage?.createMessageComponentCollector !== 'function') return null;
  const collector = sentMessage.createMessageComponentCollector({
    componentType: ComponentType.StringSelect,
    time: 120_000,
  });
  collector.on('end', async () => {
    try {
      const rows = (sentMessage.components || []).map(row => {
        const select = row.components?.find(component => component.type === ComponentType.StringSelect);
        if (!select) return ActionRowBuilder.from(row);
        return new ActionRowBuilder().addComponents(
          StringSelectMenuBuilder.from(select).setDisabled(true)
        );
      });
      await sentMessage.edit({ components: rows });
    } catch {
      // Deleted messages and expired ephemeral responses need no further cleanup.
    }
  });
  return collector;
}

async function sendHelpCard(message, config, category = 'overview') {
  if (!await hasEmbedLinksPermission(message)) {
    const prefix = String(config.prefix || '!');
    const groups = configuredHelpGroups(config);
    const summary = groups.map(group => group.label + ': ' + group.commands.join(', ')).join('\n');
    return message.reply({
      content: truncateText('SK Command Center · Prefix: ' + prefix + ' · Commands: ' +
        Object.keys(aliases).filter(name => name !== 'help').length + '\n' + summary +
        '\nUse ' + prefix + 'help <command> for details.', 1900),
      allowedMentions: { parse: [] },
    });
  }
  const sent = await message.reply(helpPayload(category, config, message.author.id, message.guild, message.client));
  attachHelpCollector(sent, message.author.id);
  return sent;
}

function editDistance(left, right) {
  const a = String(left || ''), b = String(right || '');
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

function closestCommands(query) {
  return Object.keys(aliases)
    .filter(name => name !== 'help')
    .map(name => ({ name, distance: editDistance(query, name) }))
    .filter(item => item.distance <= Math.max(2, Math.floor(String(query).length / 3)))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(item => item.name);
}

async function helpReply(message, config, args = []) {
  const query = String(args[0] || '').trim().toLowerCase();
  if (!query) return sendHelpCard(message, config, 'overview');

  const canonical = commandMap.get(query) || query;
  const selectedGroup = HELP_GROUPS.find(group => group.key === canonical);
  if (selectedGroup) return sendHelpCard(message, config, canonical);

  const doc = commandHelp[canonical];
  if (!doc || !Object.hasOwn(aliases, canonical)) {
    const suggestions = closestCommands(query);
    const suggestionText = suggestions.length
      ? '\n\nClosest matches: ' + suggestions.map(name => '`' + name + '`').join(' · ')
      : '';
    return reply(message, 'Command not found',
      'No command named `' + query + '` is registered. Use `' + config.prefix + 'help` to browse the command center.' + suggestionText,
      THEME.warning);
  }

  const builtIn = (aliases[canonical] || []).filter(alias => alias !== canonical);
  const configured = Array.isArray(config.aliases?.[canonical]) ? config.aliases[canonical] : [];
  const cleanUsage = String(doc.usage || canonical).replace(/^[!$?]+/u, '');
  const cleanExample = String(doc.example || cleanUsage).replace(/^[!$?]+/u, '');
  const card = commandHelpEmbed({
    name: canonical,
    prefix: String(config.prefix || '!'),
    doc: { ...doc, usage: cleanUsage, example: cleanExample },
    aliases: [...new Set([...builtIn, ...configured])],
    client: message.client,
  });
  if (!await hasEmbedLinksPermission(message)) {
    return reply(message, String(config.prefix || '!') + canonical, doc.summary +
      '\nSyntax: ' + String(config.prefix || '!') + cleanUsage +
      '\nAccess: ' + doc.access +
      '\nExample: ' + String(config.prefix || '!') + cleanExample, THEME.primary);
  }
  return message.reply({ embeds: [card], allowedMentions: { parse: [] } });
}

const moderator = (message, config) => message.isBotOwner === true || isModerator(message.member, config);
const administrator = (message, config) => message.isBotOwner === true || isAdmin(message.member, config, message.guild?.ownerId);
const allowed = (message, config, name) => isCommandAllowed(message, config, name);
const target = async (message, raw) => {
  const mentioned = message.mentions.members.first();
  if (mentioned) return mentioned;
  const id = String(raw || '').replace(/[<@!>]/gu, '');
  if (!/^\d{17,20}$/u.test(id)) return null;
  return message.guild.members.cache.get(id) || await message.guild.members.fetch(id).catch(() => null);
};
const why = args => args.slice(1).join(' ') || 'No reason provided';
const channelFor = (guild, reference) => {
  if (!reference) return null;
  const normalized = String(reference).trim().replace(/^<#|>$/gu, '').replace(/^#/, '');
  return guild.channels.cache.get(normalized) || guild.channels.cache.find(channel => channel.name === normalized);
};
const DEFAULT_TRACKING_CHANNEL_ID = '1580179966505787404';
async function validatedTrackerChannel(guild, reference) {
  const channelId = String(reference || '').trim().replace(/^<#|>$/gu, '');
  if (!guild || !/^\d{17,22}$/u.test(channelId)) return null;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || channel.guildId !== guild.id ||
      ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return null;
  const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const permissions = botMember ? channel.permissionsFor(botMember) : null;
  if (!permissions?.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ])) return null;
  return channel;
}
async function sendAuditLog(client, guildId, kind, title, description, color = 0x8b93ff) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;
  const config = guildConfig(guildId);
  const channel = channelFor(guild, config.logChannels?.[kind] || config.logChannels?.all);
  if (channel?.isTextBased()) await channel.send({ embeds: [embed(title, description, color, client)] , allowedMentions: { parse: [] } }).catch(() => {});
}
function auditCategory(entry) {
  const type = String(entry?.type || '').toLowerCase();
  if (['moderation', 'role-management'].includes(type)) return 'moderation';
  if (type === 'announcement') return 'announcements';
  if (['duel-host', 'duel-access'].includes(type)) return 'duel';
  if (['tracker-start', 'tracker-remove'].includes(type)) return 'tracking';
  if (type === 'member-join' || type === 'member-leave') return 'members';
  if (type === 'message-delete' || type === 'message-edit') return 'messages';
  if (type === 'avatar-change') return 'avatars';
  return 'all';
}
function recordAudit(client, entry, { kind, title = 'Audit event', description = '', color = 0x8b93ff } = {}) {
  addLog(entry);
  if (entry.guildId) void sendAuditLog(client, entry.guildId, kind || auditCategory(entry), title, description, color);
}
const LOG_CATEGORY_TYPES = {
  moderation: new Set(['moderation', 'role-management']),
  announcements: new Set(['announcement']),
  duel: new Set(['duel-host', 'duel-access']),
  tracking: new Set(['tracker-start', 'tracker-remove']),
  members: new Set(['member-join', 'member-leave']),
  messages: new Set(['message-delete', 'message-edit']),
  avatars: new Set(['avatar-change']),
};
function selectAuditEntries(guildId, category = 'all', search = '') {
  const allowed = LOG_CATEGORY_TYPES[category];
  const needle = String(search || '').trim().toLocaleLowerCase('en-US');
  return getState().logs.filter(entry => {
    if (String(entry.guildId || '') !== String(guildId)) return false;
    if (allowed && !allowed.has(String(entry.type || '').toLowerCase())) return false;
    if (category !== 'all' && !allowed) return false;
    return !needle || JSON.stringify(entry).toLocaleLowerCase('en-US').includes(needle);
  });
}
function auditEntryLine(entry, index) {
  const when = entry.at ? new Date(entry.at).toISOString().replace('T', ' ').replace('Z', ' UTC') : 'time unavailable';
  const subject = entry.targetId ? ' · target ' + entry.targetId : '';
  const actor = entry.executorId ? ' · actor ' + entry.executorId : '';
  const reason = entry.reason ? '\nReason: ' + String(entry.reason).slice(0, 180) : '';
  const detail = entry.roleName ? '\nRole: ' + entry.roleName : entry.roomId ? '\nRoom: ' + entry.roomId : '';
  return '**' + (index + 1) + '. ' + String(entry.action || entry.type || 'event').slice(0, 80) +
    '**\n' + when + actor + subject + detail + reason;
}
async function punish(message, config, commandName, label, member, reason, operation, dmMessage = '') {
  if (!member) return reply(message, 'Target required', 'Mention a valid member or provide a valid member ID.', 0xef4444);
  const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
  const safetyError = targetSafetyError({
    actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId,
    actorIsBotOwner: message.isBotOwner === true,
    requireBotHierarchy: ['ban', 'kick', 'mute', 'unmute'].includes(commandName),
  });
  if (safetyError) return reply(message, 'Action blocked', safetyError, 0xef4444);
  const safeReason = String(reason || 'No reason provided').trim().slice(0, 450) || 'No reason provided';
  try {
    const dmEnabled = config.dmPunishments !== false && config.commands?.[commandName]?.dm !== false;
    const allowedMentions = { parse: [], users: [], roles: [], repliedUser: false };
    const dmPayload = commandName === 'ban'
      ? {
          embeds: [banNoticeEmbed({
            client: message.client,
            serverName: message.guild.name,
            reason: safeReason,
            customMessage: dmMessage
          })],
          allowedMentions
        }
      : dmMessage
        ? { content: dmMessage, allowedMentions }
        : { embeds: [embed(`You were ${label}`, `Server: **${message.guild.name}**\\nReason: ${safeReason}`, THEME.warning, message.client)] };
    let dm;
    if (commandName === 'ban') {
      // Wait for Discord to accept the DM, then issue the ban immediately (no timer).
      dm = await sendBanNoticeThenBan(member, dmPayload, operation, { enabled: dmEnabled });
    } else {
      await operation();
      dm = await sendSafeDM(member, dmPayload, { enabled: dmEnabled });
    }
    const dmStatus = dm.status === 'sent' ? (commandName === 'ban' ? 'delivered before ban' : 'delivered')
      : dm.status === 'disabled' ? 'disabled by server settings'
      : dm.status === 'recipient-unavailable' ? 'not delivered (recipient DMs are closed)'
      : dm.status === 'unavailable' ? 'not delivered (recipient user unavailable)'
      : dm.status === 'failed' ? 'not delivered (Discord rejected the DM; check bot logs)'
      : 'not delivered';
    recordAudit(message.client, {
      type: 'moderation', guildId: message.guild.id, action: label, executorId: message.author.id,
      targetId: member.id, reason: safeReason, dmStatus: dm.status,
    }, {
      kind: 'all', title: `${label} action`,
      description: `<@${member.id}> was ${label}.\\n**Reason:** ${safeReason}\\n**DM:** ${dmStatus}`,
      color: 0xf59e0b,
    });
    return reply(message, `${label} complete`,
      `${member.user.tag || member.user.username} was ${label}.\\n**Reason:** ${safeReason}\\n**DM notice:** ${dmStatus}.`,
      0x23a55a);
  } catch (error) {
    return reply(message, 'Action failed', friendlyDiscordError(error), 0xef4444);
  }
}
async function interactionAsMessage(interaction, actorMember) {
  const options = interaction.options;
  const user = options.getUser('user');
  const targetMember = user ? (interaction.guild.members.cache.get(user.id) || await interaction.guild.members.fetch(user.id).catch(() => null)) : null;
  const role = options.getRole('role');
  const selectedChannel = options.getChannel('channel');
  const destinationChannel = options.getChannel('destination_channel');
  const recipient = options.getUser('recipient');
  const mentionable = options.getMentionable('mention');
  const duelTarget = interaction.commandName === 'duel' ? options.getMentionable('target') : null;
  const name = interaction.commandName === 'newdetect' ? 'newgamedetect' : interaction.commandName;
  let args = [];
  if (name === 'help') args = [options.getString('command') || ''];
  if (name === 'ban') {
    const dmMessage = options.getString('dm_message') || '';
    args = [targetMember?.id, options.getString('reason') || 'No reason provided', ...(dmMessage ? ['--dm', dmMessage] : [])];
  }
  else if (['kick', 'warn'].includes(name)) args = [targetMember?.id, options.getString('reason') || 'No reason provided'];
  else if (name === 'mute') args = [targetMember?.id, options.getString('duration') || '10m', options.getString('reason') || 'No reason provided'];
  else if (name === 'unban') args = [options.getString('user_id'), options.getString('reason') || 'No reason provided'];
  else if (['unmute', 'warnings'].includes(name)) args = [targetMember?.id];
  else if (name === 'removewarn') args = [targetMember?.id, options.getInteger('number')];
  else if (name === 'clear') args = [options.getInteger('amount') || 10];
  else if (name === 'purge') {
    const filter = options.getSubcommand();
    const count = String(options.getInteger('count') || MAX_PURGE_COUNT);
    if (filter === 'user') args = [filter, options.getUser('user')?.id || '', count];
    else if (['match', 'not', 'startswith', 'endswith'].includes(filter)) args = [filter, options.getString('text') || '', count];
    else if (filter === 'after') args = [filter, options.getString('target') || '', count];
    else args = [filter, count];
  }
  else if (name === 'leaderboard') args = [options.getString('type') || 'chat', options.getString('period') || 'week', options.getInteger('count') || 10];
  else if (name === 'remindme') args = [options.getString('time') || '', options.getString('reminder') || ''];
  else if (name === 'afk') args = [options.getString('reason') || ''];
  else if (name === 'slowmode') args = [options.getString('duration') ?? '0'];
  else if (name === 'nick') args = [targetMember?.id, options.getString('nickname') || ''];
  else if (name === 'role') args = [options.getString('action'), targetMember?.id, role ? '<@&' + role.id + '>' : ''];
  else if (name === 'move') args = [targetMember?.id];
  else if (name === 'track') args = [options.getString('player'), options.getString('duration') || 'forever', options.getString('destination') || 'both', destinationChannel?.id || ''];
  else if (name === 'untrack') args = [options.getString('player')];
  else if (name === 'trackchannel') args = [selectedChannel?.id || ''];
  else if (name === 'logs') args = [options.getString('category') || 'all', options.getString('search') || '', ...(options.getBoolean('export') ? ['export'] : [])];
  else if (name === 'logchannel') args = [options.getString('category'), options.getChannel('channel')?.id || 'off'];
  else if (name === 'newgamedetect') args = [options.getBoolean('enabled') ? 'on' : 'off', options.getString('destination') || '', selectedChannel?.id || '', recipient?.id || '', options.getString('ping') || ''];
  else if (name === 'prefix') args = [options.getString('value')];
  else if (name === 'alias') args = [options.getString('command'), options.getString('alias'), options.getString('action') || 'add'];
  else if (name === 'memory') { const action = options.getSubcommand(); args = [action, options.getString('key') || '', options.getString('content') || '', options.getString('query') || '']; }
  else if (name === 'announce') {
    const destination = options.getString('destination');
    const targetId = destination === 'channel' ? (selectedChannel?.id || '') : (recipient?.id || '');
    const mentionText = mentionableToken(mentionable);
    args = [destination, targetId, options.getString('message') || '', mentionText, ...(options.getBoolean('mass_mentions') ? ['--mass'] : [])];
  }
  else if (name === 'duel') {
    const group = options.getSubcommandGroup(false);
    const subcommand = options.getSubcommand(false);
    if (group === 'access') args = ['access', subcommand, duelTarget?.user ? 'user' : 'role', duelTarget?.id || ''];
    else args = [subcommand, options.getString('room') || '', ...(options.getString('channel_name') ? ['--channel-name', options.getString('channel_name')] : [])];
  }
  return {
    guild: interaction.guild, member: actorMember, author: interaction.user,
    client: interaction.client, channel: interaction.channel,
    commandName: name, commandArgs: args,
    mentions: {
      members: { first: () => targetMember || (mentionable?.user ? mentionable : null) },
      users: { first: () => recipient || targetMember?.user || (duelTarget?.user || mentionable?.user || null) },
      roles: { first: () => role || (duelTarget && !duelTarget.user ? duelTarget : null) || (mentionable && !mentionable.user ? mentionable : null) },
      channels: { first: () => selectedChannel || destinationChannel || null, find: predicate => [selectedChannel, destinationChannel].find(channel => channel && predicate(channel)) || null },
    },
    delete: async () => {},
    deleteReply: async () => interaction.deleteReply().catch(() => {}),
    reply: payload => replyToInteraction(interaction, payload, MessageFlags.Ephemeral),
  };
}
export function createDiscordBot({ onStatus = () => {} } = {}) {
  const client = new Client(createDiscordClientOptions());
  const community = createCommunityManager({ client, dataFile: path.join(dataRoot, 'community.json') });
  let communityAvailable = false;
  const communityReady = community.initialize().then(() => { communityAvailable = true; return true; }).catch(error => {
    console.error('[SK Community] Persistence initialization failed:', error?.message || error);
    return false;
  });
  const botOwnerAuthority = createBotOwnerAuthority({ dataRoot });
  const isBotOwner = botOwnerAuthority.isBotOwner;
  const isActualGuildOwner = botOwnerAuthority.isActualGuildOwner;
  const isAuthorizedBotOperator = botOwnerAuthority.isAuthorizedBotOperator;
  const isAdminForBot = (member, config, guildOwnerId) => isBotOwner(member, member?.guild) || isAdmin(member, config, guildOwnerId);
  let trackerTimer;
  let aiAssistant;
  const publicAIChatChannelId = getAIConfig().publicChatChannelId;
  const applyPresence = () => client.user?.setPresence({ status: 'online', activities: [{ name: 'Dev by Abdelalim', type: 0 }] });
  client.once('clientReady', async () => {
    applyPresence();
    await communityReady;
    if (communityAvailable) {
      community.syncVoiceSessions();
      community.start();
    }
    await botOwnerAuthority.initialize(client).catch(error => {
      console.error('[SK Owner] Delegated owner identity initialization failed:', error?.message || 'unknown error');
    });
    if (isAIEnabled()) {
      onStatus({ aiState: { enabled: true, status: 'starting', checkedAt: new Date().toISOString() } });
      try {
        aiAssistant = await createAIAssistant({ client, dataRoot, getGuildConfig: guildConfig, isAdmin: isAdminForBot, isBotOwner, isActualGuildOwner, isAuthorizedBotOperator });
        onStatus({ aiState: { enabled: true, status: aiAssistant ? 'ready' : 'disabled', checkedAt: new Date().toISOString(), errorCode: null } });
        console.log('[SK AI] Assistant module initialized.');
      } catch (error) {
        const errorCode = String(error?.code || error?.name || 'ERR_AI_INIT').slice(0, 48);
        onStatus({ aiState: { enabled: true, status: 'error', checkedAt: new Date().toISOString(), errorCode } });
        console.error('[SK AI] Initialization failed:', error?.message || 'unknown error');
      }
    } else {
      onStatus({ aiState: { enabled: false, status: 'disabled', checkedAt: new Date().toISOString() } });
    }
    for (const guild of client.guilds.cache.values()) {
      guildConfig(guild.id);
      await guild.commands.set(slashCommands).catch(() => {});
    }
    await persist();
    onStatus({ ready: true, username: client.user.tag, guilds: client.guilds.cache.size, status: 'online', discordPresence: 'online', activity: 'Dev by Abdelalim' });
    trackerTimer = startTracker({
      client,
      onError: (error, source) => aiAssistant?.recordRuntimeError(error, source || 'tracker-runtime')
    });
  });
  client.on('voiceStateUpdate', (oldState, newState) => {
    if (communityAvailable) community.voiceStateUpdate(oldState, newState);
  });
  client.on('shardDisconnect', () => onStatus({ ready: false, status: 'reconnecting' }));
  client.on('shardReconnecting', () => onStatus({ ready: false, status: 'reconnecting' }));
  client.on('shardResume', () => {
    applyPresence();
    onStatus({
      ready: client.isReady(),
      username: client.user?.tag || null,
      guilds: client.guilds.cache.size,
      status: client.isReady() ? 'online' : 'reconnecting',
      discordPresence: 'online',
      activity: 'Dev by Abdelalim'
    });
  });
  let executeCommand;
  let runCommand;
  client.on('messageCreate', message => {
    if (message.author?.bot) return;
    if (!message.guild) {
      const invocation = createBotPrefixInvocation(message, client.user?.id) || message;
      if (aiAssistant) void aiAssistant.handleMessage(invocation).catch(error => {
        console.error('[SK AI] DM handler failed:', error?.message || 'unknown error');
        void aiAssistant?.recordRuntimeError(error, 'discord-ai-dm');
      });
      return;
    }
    const config = guildConfig(message.guild.id);
    const text = String(message.content || '').trim();

    if (communityAvailable) {
      void communityReady.then(() => {
        if (!communityAvailable) return;
        community.recordMessage(message.guild.id, message.author.id, Number(message.createdTimestamp) || Date.now());
        const activity = community.handleIncomingMessage(message);
        if (activity.returned) {
          void replyTransient(message, 'Welcome back', 'Your AFK status has been cleared.', THEME.success);
        }
        if (activity.mentioned.length) {
          const notices = activity.mentioned.map(item => '<@' + item.userId + '> is AFK: ' + item.reason).join('\n');
          void replyTransient(message, 'AFK notice', notices, THEME.warning);
        }
      }).catch(error => {
        console.error('[SK Community] Message activity update failed:', error?.message || error);
      });
    }

    if (isTagRequest(text)) {
      void sendShadowKingsTag(message).catch(error => {
        console.error('[SK Tag] Response failed:', error?.message || 'unknown error');
      });
      return;
    }

    const command = parse(message, config);
    const isPrefixed = Boolean(config.prefix && text.startsWith(config.prefix));
    if (isPrefixed || command) {
      void runCommand(message, 'prefix').catch(error => {
        console.error('[SK Command] Prefix handler failed:', error);
        void aiAssistant?.recordRuntimeError(error, 'discord-prefix-command', message.guild.id);
        void reply(message, 'Command failed', friendlyDiscordError(error), 0xef4444);
      });
      return;
    }

    const invocation = createBotPrefixInvocation(message, client.user?.id) || message;
    if (aiAssistant) void aiAssistant.handleMessage(invocation).catch(error => {
      console.error('[SK AI] Message handler failed:', error?.message || 'unknown error');
      void aiAssistant?.recordRuntimeError(error, 'discord-ai-message', message.guild.id);
    });
  });
  executeCommand = async message => {
    if (!message.guild || message.author.bot) return;
    message.isBotOwner = isBotOwner(message.author, message.guild);
    const config = guildConfig(message.guild.id);
    const cmd = message.commandName ? { name: message.commandName, args: message.commandArgs || [] } : parse(message, config);
    if (!cmd) return;
    message.performanceCommandName = cmd.name;
    if (!aliases[cmd.name]) return reply(message, 'Unknown command', `Use **${config.prefix}help** to see available commands.`, THEME.warning);
    if (!allowed(message, config, cmd.name)) return reply(message, 'Command unavailable', 'This command is disabled or restricted by this server’s role/channel settings.', THEME.danger);
    if (config.commands?.[cmd.name]?.autoDelete && typeof message.delete === 'function') await message.delete().catch(() => {});
    if (cmd.name === 'help') return helpReply(message, config, cmd.args || []);
    if (cmd.name === 'ai-access') {
      if (!aiAssistant) return reply(message, 'SK AI UNAVAILABLE', 'The AI module is not initialized.', 0xef4444);
      try {
        const result = await aiAssistant.manageAccess({ guild: message.guild, actorId: message.author.id, action: cmd.args?.[0], targetId: message.mentions.users.first()?.id });
        return reply(message, 'SK AI access updated', result, THEME.success);
      } catch (error) {
        return reply(message, 'AI ACCESS UPDATE FAILED', String(error.message || 'Could not update AI access.'), 0xef4444);
      }
    }
    if (cmd.name === 'ping') {
      const gatewayPing = Number.isFinite(message.client.ws?.ping) && message.client.ws.ping >= 0
        ? Math.round(message.client.ws.ping) : null;
      const responseMs = Number.isFinite(message.commandStartedAt)
        ? Number((performance.now() - message.commandStartedAt).toFixed(2)) : null;
      const gatewayLabel = gatewayPing === null ? '— (not available yet)' : gatewayPing + ' ms';
      const responseLabel = responseMs === null ? '—' : responseMs + ' ms';
      return reply(message, 'Gateway diagnostics',
        'Live Discord connection and local command response measurements.', THEME.primary,
        [{ name: 'Discord Gateway', value: gatewayLabel }, { name: 'Bot Response', value: responseLabel },
          { name: 'Measurement', value: gatewayPing === null ? 'Gateway heartbeat is not available yet.' : 'Gateway heartbeat from Discord.js; bot response is local handling time, not a network benchmark.' }]);
    }
    if (cmd.name === 'duel') {
      const args = cmd.args || [];
      const owner = message.isBotOwner === true;
      const section = String(args[0] || '').toLowerCase();
      if (section === 'info') return reply(message, 'SK FLEET DUEL REGIONS',
        '**EU** — Europe\n**US** — America\n**Asia** — Asia\n\nUse !duel host EU, !duel host US, !duel host Asia, or /duel host.', 0x941b2b);
      if (section === 'access') {
        if (!owner) return reply(message, 'OWNER ONLY', 'Only this Discord server’s owner can grant, revoke, or list Duel hosting access.', 0xef4444);
        const action = String(args[1] || '').toLowerCase();
        const grants = listDuelAccess(config.duelAccess);
        if (action === 'list') {
          const users = grants.users.map(row => '<@' + row.id + '> · granted ' + (row.grantedAt || 'date unavailable')).join('\n') || 'None';
          const roles = grants.roles.map(row => '<@&' + row.id + '> · granted ' + (row.grantedAt || 'date unavailable')).join('\n') || 'None';
          return reply(message, 'DUEL HOST ACCESS', '**Discord server owner**\n<@' + message.guild.ownerId + '>\n\n**Delegated SK bot owner**\n' + (message.isBotOwner && message.author.id !== message.guild.ownerId ? '<@' + message.author.id + '>' : 'None configured in this server') + '\n\n**Authorized users**\n' + users + '\n\n**Authorized roles**\n' + roles, 0x941b2b);
        }
        if (!['grant','revoke'].includes(action)) return reply(message, 'DUEL ACCESS SYNTAX', '!duel access grant @user|@role\n!duel access revoke @user|@role\n!duel access list', 0xef4444);
        const user = message.mentions.users.first();
        const role = message.mentions.roles.first();
        const kind = user ? 'users' : role ? 'roles' : null;
        const target = user || role;
        if (!target || !kind) return reply(message, 'TARGET REQUIRED', 'Mention one server member or one server role.', 0xef4444);
        if (user) {
          if (user.id === message.guild.ownerId) return reply(message, 'OWNER ALREADY AUTHORIZED', 'The server owner has permanent hosting access.', 0xef4444);
          const member = await message.guild.members.fetch(user.id).catch(() => null);
          if (!member) return reply(message, 'MEMBER NOT FOUND', 'The selected user must be a current member of this Discord server.', 0xef4444);
        } else {
          const guildRole = message.guild.roles.cache.get(role.id);
          if (!guildRole || guildRole.id === message.guild.id) return reply(message, 'INVALID ROLE', 'Select a valid non-everyone role from this server.', 0xef4444);
          if (action === 'grant' && message.member.roles.cache.has(role.id)) return reply(message, 'OWNER ALREADY AUTHORIZED', 'You already have permanent owner access; granting one of your own roles is unnecessary.', 0xef4444);
        }
        try {
          config.duelAccess = action === 'grant'
            ? grantDuelAccess(config.duelAccess, kind, target.id, message.author.id)
            : revokeDuelAccess(config.duelAccess, kind, target.id);
          await persist();
          recordAudit(message.client, { type: 'duel-access', guildId: message.guild.id, executorId: message.author.id, action, targetType: kind, targetId: target.id }, {
            title: action === 'grant' ? 'Duel hosting access granted' : 'Duel hosting access revoked',
            description: (kind === 'users' ? 'User <@' + target.id + '>' : 'Role <@&' + target.id + '>') + ' · ' + action + ' by server owner.',
            color: action === 'grant' ? 0x23a55a : 0xef4444,
          });
          return reply(message, action === 'grant' ? 'DUEL ACCESS GRANTED' : 'DUEL ACCESS REVOKED',
            (kind === 'users' ? '<@' + target.id + '>' : '<@&' + target.id + '>') + (action === 'grant' ? ' can now host' : ' can no longer host') + ' SK Fleet Duel presets through this bot.', action === 'grant' ? 0x23a55a : 0xef4444);
        } catch (error) { return reply(message, 'ACCESS UPDATE FAILED', error.message, 0xef4444); }
      }
      if (section !== 'host') return reply(message, 'SK DUEL COMMANDS', '!duel host EU|US|Asia\n!duel access grant @user|@role\n!duel access revoke @user|@role\n!duel access list\n!duel info', 0x941b2b);
      const roleIds = message.member?.roles?.cache ? [...message.member.roles.cache.keys()] : [];
      if (!message.isBotOwner && !isDuelAuthorized({ guildOwnerId: message.guild.ownerId, userId: message.author.id, roleIds, access: config.duelAccess }))
        return reply(message, 'ACCESS DENIED', 'You are not authorized to host Fleet Duel rooms through SK Moderator. Contact the Discord server owner to request access.', 0xef4444);
      let duelOptions;
      try { duelOptions = parseDuelHostArgs(args.slice(1)); }
      catch (error) { return reply(message, 'INVALID DUEL OPTIONS', error.message, 0xef4444); }
      const preset = canonicalDuelPreset(duelOptions.preset);
      const publicRegion = resolveDuelPreset(preset);
      if (!preset || !publicRegion) return reply(message, 'INVALID DUEL REGION', 'Choose EU, US, or Asia. Use !duel info for details.', 0xef4444);
      const rateNow = Date.now();
      config.duelLaunchAttempts ||= {};
      const previous = config.duelLaunchAttempts[message.author.id];
      const replay = previous && previous.preset === preset && previous.channelName === (duelOptions.channelName || null) && rateNow - previous.at < 7200000;
      if (!replay) {
        config.duelRateLimit ||= { users: {}, guild: { startedAt: rateNow, count: 0 } };
        config.duelRateLimit.users ||= {};
        config.duelRateLimit.guild ||= { startedAt: rateNow, count: 0 };
        const rate = config.duelRateLimit;
        if (rateNow - Number(rate.users[message.author.id] || 0) < 15000)
          return reply(message, 'DUEL RATE LIMIT', 'Please wait 15 seconds between new Duel hosting requests.', 0xef4444);
        if (rateNow - Number(rate.guild.startedAt || 0) >= 60000) rate.guild = { startedAt: rateNow, count: 0 };
        if (Number(rate.guild.count || 0) >= 4)
          return reply(message, 'GUILD RATE LIMIT', 'This server has reached its four new Duel launches per minute limit. Try again shortly.', 0xef4444);
        rate.users[message.author.id] = rateNow;
        rate.guild.count = Number(rate.guild.count || 0) + 1;
      }
      const attempt = replay ? previous : { preset, channelName: duelOptions.channelName || null, key: randomUUID(), at: rateNow };
      config.duelLaunchAttempts[message.author.id] = attempt;
      await persist();
      const progressMessage = message.commandName ? null : await message.reply({
        embeds: [embed('Fleet Duel · Request received', 'Fleet is preparing your private room. This card will update when the result is confirmed.', THEME.primary, message.client)],
      }).catch(() => null);
      const finishDuelReply = (title, description, color) => progressMessage
        ? progressMessage.edit({ embeds: [embed(title, description, color)] }).catch(() => reply(message, title, description, color))
        : reply(message, title, description, color);
      try {
        const room = await hostFleetDuel({ preset, channelName: duelOptions.channelName, guildId: message.guild.id, discordUserId: message.author.id, requestId: attempt.key });
        delete config.duelLaunchAttempts[message.author.id];
        await persist();
        recordAudit(message.client, { type: 'duel-host', guildId: message.guild.id, executorId: message.author.id, preset, publicRegion: publicRegion.name, roomId: room.id, status: room.status }, {
          title: 'Fleet Duel hosted', description: '**' + publicRegion.name + '** · requested by <@' + message.author.id + '>', color: 0x23a55a,
        });
        return finishDuelReply('SK FLEET DUEL HOSTED', '**Region:** ' + publicRegion.name + '\n**Room:** ' + (room.name || publicRegion.name) + '\n**Status:** ' + room.status + '\n**Host:** <@' + message.author.id + '>\n**Join:** ' + room.invite + '\n\nThe Fleet backend confirmed the live room invitation.', 0x23a55a);
      } catch (error) {
        if (!error.uncertain && error.status !== 504) { delete config.duelLaunchAttempts[message.author.id]; await persist(); }
        recordAudit(message.client, { type: 'duel-host', guildId: message.guild.id, executorId: message.author.id, preset, status: 'failed', code: error.code || 'HOST_FAILED' }, {
          title: 'Fleet Duel hosting failed', description: '**' + preset + '** · requested by <@' + message.author.id + '> · ' + (error.code || 'HOST_FAILED'), color: 0xef4444,
        });
        return finishDuelReply('DUEL HOSTING FAILED IN ' + publicRegion.name, (error.message || 'The Fleet hosting service is unavailable.') + '\n\n' + (error.uncertain || error.status === 504 ? 'The result may be uncertain. Re-run the same region shortly to safely reuse the request ID; check Hosted Rooms before choosing another region.' : 'No successful hosting confirmation was received.'), 0xef4444);
      }
    }

    if (['announce', 'logs', 'logchannel', 'trackchannel', 'memory'].includes(cmd.name)) {
      if (!administrator(message, config)) return reply(message, 'Access Restricted', 'This command is limited to the server owner, native Administrators, and configured Administrator Roles.', 0xef4444);
    } else if (!moderator(message, config) && !(['mute', 'unmute'].includes(cmd.name) && hasTimeoutPermission(message.member)) && !(cmd.name === 'role' && administrator(message, config)) && !['track', 'tracklist', 'untrack', 'duel', 'ping', 'leaderboard', 'remindme', 'afk'].includes(cmd.name)) {
      return reply(message, 'Moderator Access Required', 'You need a configured Moderator role or Manage Server permission to use this command.', 0xef4444);
    }
    if (cmd.name === 'logs') {
      const args = [...(cmd.args || [])];
      const exportAll = String(args[0] || '').toLowerCase() === 'export';
      const exportIndex = args.findIndex(value => String(value).toLowerCase() === 'export');
      const category = String(exportAll ? args[1] || 'all' : args[0] || 'all').toLowerCase();
      const search = (exportAll ? args.slice(2) : args.slice(1)).filter(value => String(value).toLowerCase() !== 'export').join(' ').trim();
      if (category !== 'all' && !LOG_CATEGORY_TYPES[category]) return reply(message, 'Unknown log category', 'Choose all, moderation, announcements, duel, tracking, members, messages, or avatars.', 0xef4444);
      const entries = selectAuditEntries(message.guild.id, category, search);
      if (exportIndex >= 0) {
        const exportRows = entries.slice(0, 250);
        if (!exportRows.length) return reply(message, 'No matching audit entries', 'Nothing matched the selected category and search text.', 0x8b93ff);
        const file = new AttachmentBuilder(Buffer.from(JSON.stringify(exportRows, null, 2), 'utf8'), { name: 'sk-audit-' + category + '-' + Date.now() + '.json' });
        try { await message.author.send({ files: [file] }); }
        catch { return reply(message, 'Audit export not delivered', 'The JSON export contains moderation data and was not posted publicly. Enable direct messages from server members, then retry.', 0xef4444); }
        return reply(message, 'Audit export sent privately', 'Sent **' + exportRows.length + '** matching entries to your DMs as JSON' + (entries.length > exportRows.length ? '. The export is capped at 250 newest records.' : '.'), 0x23a55a);
      }
      const rows = entries.slice(0, 10).map(auditEntryLine);
      const description = rows.length ? rows.join('\n\n').slice(0, 3900) : 'No matching audit entries.';
      return reply(message, 'Audit logs · ' + category, description, THEME.primary);
    }
    if (cmd.name === 'logchannel') {
      const category = String(cmd.args[0] || '').toLowerCase();
      if (!['all', 'moderation', 'announcements', 'duel', 'tracking', 'members', 'messages', 'avatars'].includes(category))
        return reply(message, 'Log channel syntax', 'Use ' + config.prefix + 'logchannel <all|moderation|announcements|duel|tracking|members|messages|avatars> <#channel|off>.', 0xef4444);
      const reference = String(cmd.args[1] || 'off').trim();
      if (reference.toLowerCase() === 'off') config.logChannels[category] = '';
      else {
        const selected = channelFor(message.guild, reference);
        if (!selected?.isTextBased() || selected.guildId !== message.guild.id) return reply(message, 'Invalid log channel', 'Choose an accessible text channel in this server.', 0xef4444);
        config.logChannels[category] = selected.id;
      }
      await persist();
      recordAudit(message.client, { type: 'log-channel-config', guildId: message.guild.id, action: 'log-channel-' + category, executorId: message.author.id, channelId: config.logChannels[category] || null }, { kind: 'all', title: 'Audit destination updated', description: '**' + category + '** → ' + (config.logChannels[category] ? '<#' + config.logChannels[category] + '>' : 'disabled'), color: 0x23a55a });
      return reply(message, 'Log destination updated', '**' + category + '** logs → ' + (config.logChannels[category] ? '<#' + config.logChannels[category] + '>' : 'disabled; fallback to All logs when configured') + '.', 0x23a55a);
    }
    if (cmd.name === 'memory') {
      if (!aiAssistant?.manageMemory) return reply(message, 'Memory Unavailable', 'SK AI persistent memory is not initialized on this bot process.', THEME.danger);
      const action = String(cmd.args?.[0] || 'list').toLowerCase();
      const key = String(cmd.args?.[1] || '').trim();
      const content = message.commandName ? String(cmd.args?.[2] || '') : (cmd.args || []).slice(2).join(' ');
      const query = message.commandName ? String(cmd.args?.[3] || '') : action === 'list' ? (cmd.args || []).slice(1).join(' ') : '';
      let outcome;
      try { outcome = await aiAssistant.manageMemory({ guild: message.guild, actorId: message.author.id, action, key, content, query }); }
      catch (error) { return reply(message, 'Memory Action Failed', String(error.message || 'The memory change failed.').slice(0, 700), THEME.danger); }
      if (action === 'list' || action === 'view') {
        const items = outcome.items || [];
        if (!items.length) return reply(message, 'Saved Server Memory', 'No saved memory items matched this request.', THEME.primary);
        const shown = items.slice(0, 10);
        const body = shown.map((item, index) => '**' + (index + 1) + '. ' + item.key + '**\n' + String(item.content || '').slice(0, 125)).join('\n\n') + (items.length > shown.length ? '\n\nShowing 10 of ' + items.length + ' items. Filter with memory list <search>.' : '');
        if (!message.commandName) {
          const dm = await sendSafeDM(message.author, { content: ('**Saved server memory**\n\n' + body).slice(0, 1800), allowedMentions: { parse: [] } });
          if (!dm.sent) return reply(message, 'Memory List Not Delivered', 'I could not send saved memory privately. Enable DMs from server members and retry; memory contents were not posted in this channel.', THEME.danger);
          return reply(message, 'Memory List Sent Privately', 'Sent **' + items.length + '** matching saved item(s) to your DMs.', THEME.success);
        }
        return reply(message, 'Saved Server Memory', body.slice(0, 1800), THEME.primary);
      }
      if (['add', 'edit', 'remove', 'delete'].includes(action)) return reply(message, action === 'add' ? 'Memory Added' : action === 'edit' ? 'Memory Updated' : 'Memory Removed', action === 'remove' || action === 'delete' ? 'Removed **' + key + '** from shared server memory.' : 'Saved **' + outcome.key + '** in persistent shared server memory.', THEME.success);
      return reply(message, 'Memory Command Syntax', 'memory list [search]\nmemory add <key> <content>\nmemory edit <key> <new content>\nmemory remove <key>', THEME.danger);
    }
    const roleActionOffset = cmd.name === 'role' && ['add', 'remove', 'del', 'toggle'].includes(String(cmd.args[0] || '').toLowerCase()) ? 1 : 0;
    const member = await target(message, cmd.args[roleActionOffset]);
    if (cmd.name === 'ban') {
      let parsedBan;
      try { parsedBan = parseBanCommandArguments(cmd.args); }
      catch (error) { return reply(message, 'Ban command syntax', error.message, THEME.danger); }
      const reason = parsedBan.reason;
      if (reason && extractDuration(reason)) {
        return reply(message, 'Timed bans unavailable', 'This **ban** command is permanent. A duration such as **3s** is not an expiry time. Use **mute** for a timed restriction; timed-ban expiry is not configured.', THEME.danger);
      }
      return punish(message, config, 'ban', 'ban', member, reason, () => member.ban({ reason }), parsedBan.dmMessage);
    }
    if (cmd.name === 'kick') return punish(message, config, 'kick', 'kick', member, why(cmd.args), () => member.kick(why(cmd.args)));
    if (cmd.name === 'mute') {
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      if (!hasTimeoutPermission(message.member)) return reply(message, 'Timeout Permission Required', 'You need the Discord **Moderate Members** permission to timeout members.', THEME.danger);
      if (!hasTimeoutPermission(botMember)) return reply(message, 'Bot Permission Missing', 'SK Moderator needs **Moderate Members** to apply Discord timeouts.', THEME.danger);
      let timeout;
      try { timeout = parseTimeoutCommand(cmd.args.slice(1).join(' ')); }
      catch { return reply(message, 'Invalid timeout duration', 'Discord timeouts must be between **1s** and **28d**. Use s, m, h, d, w, mo or y; a bare number means minutes.', THEME.danger); }
      return punish(message, config, 'mute', 'muted', member, timeout.reason, () => {
        const expiresAt = timeoutExpiryTimestamp(timeout.durationMs);
        return member.disableCommunicationUntil(new Date(expiresAt), timeout.reason);
      });
    }
    if (cmd.name === 'unmute') {
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      if (!hasTimeoutPermission(message.member)) return reply(message, 'Timeout Permission Required', 'You need the Discord **Moderate Members** permission to remove timeouts.', THEME.danger);
      if (!hasTimeoutPermission(botMember)) return reply(message, 'Bot Permission Missing', 'SK Moderator needs **Moderate Members** to remove Discord timeouts.', THEME.danger);
      return punish(message, config, 'unmute', 'unmuted', member, 'Manual unmute', () => member.disableCommunicationUntil(null, 'Manual unmute'));
    }
    if (cmd.name === 'unban') {
      if (!cmd.args[0]) return reply(message, 'User ID required', `Use **${config.prefix}unban <user-id> [reason]**.`, 0xef4444);
      try {
        await message.guild.members.unban(cmd.args[0], why(cmd.args));
        recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'unban', executorId: message.author.id, targetId: cmd.args[0], reason: why(cmd.args) }, { title: 'Unban action', description: `User **${cmd.args[0]}** can rejoin.`, color: 0x23a55a });
        return reply(message, 'Unban complete', `User **${cmd.args[0]}** can rejoin.`, 0x23a55a);
      } catch (error) { return reply(message, 'Unban failed', friendlyDiscordError(error), 0xef4444); }
    }
    if (cmd.name === 'warn') {
      if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444);
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      const safetyError = targetSafetyError({ actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId, actorIsBotOwner: message.isBotOwner === true, requireBotHierarchy: false });
      if (safetyError) return reply(message, 'Warning blocked', safetyError, 0xef4444);
      const reason = why(cmd.args).slice(0, 450);
      const rows = getState().guilds[message.guild.id].warnings ||= {};
      rows[member.id] ||= [];
      rows[member.id].push({ by: message.author.id, reason, at: new Date().toISOString() });
      await persist();
      const dm = await sendSafeDM(member, {
        embeds: [embed('You received a warning', `Server: **${message.guild.name}**\nReason: ${reason}`, 0xf59e0b)],
      }, { enabled: config.dmPunishments !== false && config.commands?.warn?.dm !== false });
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'warn', executorId: message.author.id, targetId: member.id, reason, dmStatus: dm.status }, {
        title: 'Warning issued',
        description: `<@${member.id}> now has **${rows[member.id].length}** warning(s).\n**Reason:** ${reason}\n**DM:** ${dm.status}`,
        color: 0xf59e0b,
      });
      return reply(message, 'Warning issued', `${member.user.tag || member.user.username} now has **${rows[member.id].length}** warning(s).\n**DM notice:** ${dm.status}.`, 0xf59e0b);
    }
    if (cmd.name === 'warnings' || cmd.name === 'removewarn') {
      if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444);
      const safetyError = targetSafetyError({ actor: message.member, target: member, guildOwnerId: message.guild.ownerId, actorIsBotOwner: message.isBotOwner === true, requireBotHierarchy: false });
      if (safetyError) return reply(message, 'Warning history blocked', safetyError, 0xef4444);
      const rows = getState().guilds[message.guild.id].warnings?.[member.id] || [];
      if (cmd.name === 'warnings') return reply(message, 'Warning history', rows.length ? rows.map((row, i) => `**${i + 1}.** ${row.reason} — <@${row.by}>`).join('\n') : 'No warnings found.', 0x8b93ff);
      const index = Number(cmd.args[1]);
      if (!Number.isInteger(index) || index < 1 || index > rows.length) return reply(message, 'Warning number required', `Use **${config.prefix}removewarn @user <number>**.`, 0xef4444);
      const removed = rows.splice(index - 1, 1)[0];
      await persist();
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'removewarn', executorId: message.author.id, targetId: member.id, reason: removed.reason }, { title: 'Warning removed', description: `Warning **${index}** removed from <@${member.id}>.`, color: 0x23a55a });
      return reply(message, 'Warning removed', `Removed warning **${index}** from ${member.user.tag}.`, 0x23a55a);
    }
    if (cmd.name === 'clear') {
      const argumentsList = [...(cmd.args || [])];
      const amountToken = String(argumentsList[0] || '').toLowerCase() === 'msg' ? argumentsList[1] : argumentsList[0];
      const amount = Math.max(1, Math.min(MAX_PURGE_COUNT, Number(amountToken) || 10));
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      if (!message.channel.permissionsFor(botMember)?.has(PermissionFlagsBits.ManageMessages)) {
        return reply(message, 'Clear permission missing', 'The bot needs Manage Messages in this channel.', THEME.danger);
      }
      const result = await purgeMessages(message.channel, { type: 'any', count: amount });
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'clear', executorId: message.author.id, amount: result.deleted, requested: amount, failed: result.failed }, {
        title: 'Messages cleared', description: 'Deleted **' + result.deleted + '** of **' + amount + '** requested messages in <#' + message.channel.id + '>.',
        color: 0x23a55a,
      });
      return replyTransient(message, 'Messages cleared', 'Deleted **' + result.deleted + '** / **' + amount + '** messages.' + (result.failed ? ' ' + result.failed + ' could not be deleted.' : '') + (result.olderThan14Days ? ' Older messages were removed individually.' : ''), 0x23a55a, [], { deleteInvocation: !message.commandName });
    }
    if (cmd.name === 'purge') {
      let filter;
      try { filter = parsePurgeArguments(cmd.args || []); }
      catch (error) { return reply(message, 'Purge syntax', error.message + '\nUse !purge any 1000, !purge user @user 100, or /purge with a filter.', THEME.danger); }
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      if (!message.channel.permissionsFor(botMember)?.has(PermissionFlagsBits.ManageMessages)) {
        return reply(message, 'Purge permission missing', 'The bot needs Manage Messages in this channel.', THEME.danger);
      }
      const result = await purgeMessages(message.channel, filter);
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'purge', executorId: message.author.id, filter: filter.type, requested: filter.count, deleted: result.deleted, scanned: result.scanned, failed: result.failed }, {
        title: 'Channel purge completed',
        description: '**' + filter.type.toUpperCase() + '** · ' + result.deleted + ' message(s) deleted in <#' + message.channel.id + '>.',
        color: 0x23a55a,
      });
      return replyTransient(message, 'Purge complete', 'Deleted **' + result.deleted + '** / **' + filter.count + '** matched messages.' + (result.failed ? ' ' + result.failed + ' could not be deleted.' : '') + (result.olderThan14Days ? ' Older messages were removed individually.' : '') + (!result.markerFound ? ' The reference message was not found in the scanned history.' : ''), 0x23a55a, [], { deleteInvocation: !message.commandName });
    }
    if (cmd.name === 'lock' || cmd.name === 'unlock') {
      const locked = cmd.name === 'lock';
      await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: !locked });
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: cmd.name, executorId: message.author.id }, { title: locked ? 'Channel locked' : 'Channel unlocked', description: '#' + message.channel.name + ' is now ' + (locked ? 'read-only' : 'open') + '.', color: locked ? 0xef4444 : 0x23a55a });
      return replyTransient(message, locked ? 'Channel locked' : 'Channel unlocked', '#' + message.channel.name + ' is now ' + (locked ? 'read-only' : 'open') + '.', locked ? 0xef4444 : 0x23a55a);
    }
    if (cmd.name === 'slowmode') {
      const rawDuration = String(cmd.args[0] ?? '0').trim() || '0';
      let seconds;
      try {
        seconds = parseDuration(rawDuration, { defaultUnit: 's', minMs: 0, maxMs: 21_600_000 }) / 1_000;
      } catch {
        return reply(message, 'Invalid slowmode duration', 'Use **5s**, **3m**, **1h**, or **0** to disable slowmode. A bare number means seconds; maximum is 6h.', THEME.danger);
      }
      await message.channel.setRateLimitPerUser(seconds);
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'slowmode', executorId: message.author.id, seconds }, { title: 'Slowmode updated', description: seconds + ' second(s) per user in <#' + message.channel.id + '>.', color: 0x8b93ff });
      return reply(message, 'Slowmode updated', seconds + ' second(s) per user.', 0x8b93ff);
    }
    if (cmd.name === 'nick') { if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444); const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null); const safetyError = targetSafetyError({ actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId, actorIsBotOwner: message.isBotOwner === true, requireBotHierarchy: true }); if (safetyError) return reply(message, 'Nickname change blocked', safetyError, 0xef4444); await member.setNickname(cmd.args.slice(1).join(' ') || null); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'nick', executorId: message.author.id, targetId: member.id }, { title: 'Nickname updated', description: `Nickname updated for <@${member.id}>.`, color: 0x23a55a }); return reply(message, 'Nickname updated', `${member.user.tag || member.user.username} has a new nickname.`, 0x23a55a); }
    if (cmd.name === 'role') {
      if (!member) return reply(message, 'Target required', 'Mention a valid member or provide a valid member ID.', 0xef4444);
      const rawArgs = [...(cmd.args || [])];
      let defaultAction = 'toggle';
      const requestedAction = String(rawArgs[0] || '').toLowerCase();
      if (['add', 'remove', 'del', 'toggle'].includes(requestedAction)) {
        defaultAction = requestedAction === 'del' ? 'remove' : requestedAction;
        rawArgs.shift();
      }
      const roleTokens = rawArgs.filter(token => String(token).replace(/[<@!>]/gu, '') !== member.id);
      if (!roleTokens.length && message.mentions.roles.first()) roleTokens.push('<@&' + message.mentions.roles.first().id + '>');
      let operations;
      try { operations = parseRoleOperations(roleTokens, defaultAction); }
      catch (error) { return reply(message, 'Role syntax', error.message + '\n\nUse **' + config.prefix + 'role @user +Role -Role RoleToToggle** or **' + config.prefix + 'give @user +Role**.', 0xef4444); }
      let resolved;
      try { resolved = resolveRoleOperations(message.guild.roles, operations); }
      catch (error) { return reply(message, 'Role not found', error.message, 0xef4444); }
      const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
      const actorIsOwner = message.isBotOwner === true;
      const actorIsAdmin = administrator(message, config);
      for (const operation of resolved) {
        const safetyError = roleHierarchyError({
          guildId: message.guild.id, guildOwnerId: message.guild.ownerId,
          target: member, actorMember: message.member, botMember, role: operation.role,
          actorIsOwner, actorIsAdmin, protectedRoleIds: config.protectedRoleIds || [],
        });
        if (safetyError) return reply(message, 'Role change blocked', '**' + operation.role.name + '** - ' + safetyError, 0xef4444);
      }
      const results = await withRoleMutationLock(message.guild.id + ':' + member.id,
        () => applyRoleOperations(member, resolved, 'SK Moderator role command by ' + message.author.id));
      for (const result of results) {
        if (result.status === 'unchanged') continue;
        recordAudit(message.client, {
          type: 'role-management', guildId: message.guild.id, action: result.action,
          executorId: message.author.id, targetId: member.id, roleId: result.role.id,
          roleName: result.role.name, status: result.status,
        }, {
          title: result.status === 'applied' ? 'Role ' + result.action : 'Role change failed',
          description: (result.status === 'applied' ? 'Changed ' : 'Could not change ') + '**' + result.role.name +
            '** for <@' + member.id + '> by <@' + message.author.id + '>.',
          color: result.status === 'applied' ? 0x23a55a : 0xef4444,
        });
      }
      const failures = results.filter(result => result.status === 'failed').length;
      return reply(message, failures ? 'Role changes partially completed' : 'Role changes complete',
        '**Target:** ' + (member.user.tag || member.user.username) + '\n' + summarizeRoleResults(results),
        failures ? 0xf59e0b : 0x23a55a);
    }
    if (cmd.name === 'move') { const voice = message.mentions.channels.find(channel => channel.isVoiceBased()); if (!member || !voice) return reply(message, 'Voice move syntax', `Use **${config.prefix}move @user #voice-channel**.`, 0xef4444); const safetyError = targetSafetyError({ actor: message.member, target: member, guildOwnerId: message.guild.ownerId, actorIsBotOwner: message.isBotOwner === true, requireBotHierarchy: false }); if (safetyError) return reply(message, 'Voice move blocked', safetyError, 0xef4444); await member.voice.setChannel(voice); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'voice-move', executorId: message.author.id, targetId: member.id, channelId: voice.id }, { title: 'Member moved', description: `<@${member.id}> moved to <#${voice.id}>.`, color: 0x23a55a }); return reply(message, 'Member moved', `${member.user.tag || member.user.username} → ${voice.name}.`, 0x23a55a); }
    if (cmd.name === 'track') {
      const trackAction = String(cmd.args[0] || '').trim().toLowerCase();
      if (trackAction === 'clean' && String(cmd.args[1] || '').trim().toLowerCase() === 'all') {
        const state = getState();
        const privileged = administrator(message, config) || moderator(message, config);
        const before = state.trackers.length;
        const removedItems = state.trackers.filter(item => item.guildId === message.guild.id && (privileged || item.requesterId === message.author.id));
        const removeIds = new Set(removedItems.map(item => item.id));
        state.trackers = state.trackers.filter(item => !removeIds.has(item.id));
        const removed = before - state.trackers.length;
        if (!removed) return reply(message, 'Tracker list already clean', privileged ? 'No active trackers remain in this server.' : 'You have no trackers to remove.', 0x8b93ff);
        state.trackerSessions ||= {};
        for (const [key, session] of Object.entries(state.trackerSessions)) {
          if (removeIds.has(session?.trackerId)) delete state.trackerSessions[key];
        }
        await persist();
        recordAudit(message.client, { type: 'tracker-remove', guildId: message.guild.id, action: 'track-clean-all', executorId: message.author.id, count: removed, scope: privileged ? 'guild' : 'requester' }, { title: 'All player trackers cleaned', description: removed + ' tracker(s) removed by <@' + message.author.id + '>.', color: 0xf59e0b });
        return reply(message, 'Trackers cleaned', 'The selected tracker records have been removed.', THEME.success, [
          { name: 'Removed', value: '`' + removed + '` tracker(s)' },
          { name: 'Scope', value: privileged ? 'All trackers in this server' : 'Your trackers only' },
          { name: 'Requested by', value: '<@' + message.author.id + '>' },
        ]);
      }
      const playerName = String(cmd.args[0] || '').trim();
      if (!isValidTrackerName(playerName)) return reply(message, 'Player name required', 'Use ' + config.prefix + 'track "PlayerName" [forever|count] [channel|dm|both] [#channel].\nTo remove every tracker you own: ' + config.prefix + 'track clean all', 0xef4444);
      const duration = String(cmd.args[1] || 'forever').toLowerCase();
      const forever = duration === 'forever';
      const count = Number(duration);
      if (!forever && (!Number.isInteger(count) || count < 1 || count > 1000)) return reply(message, 'Invalid tracking duration', 'Use forever or a notification count from 1 to 1,000.', 0xef4444);
      const destination = String(cmd.args[2] || 'both').toLowerCase();
      if (!['channel', 'dm', 'both'].includes(destination)) return reply(message, 'Invalid destination', 'Choose channel, dm, or both.', 0xef4444);
      let deliveryChannel = null;
      let channelWarning = '';
      let trackerChannelId = null;
      if (destination !== 'dm') {
        const explicitChannel = String(cmd.args[3] || '').trim();
        if (explicitChannel) {
          deliveryChannel = await validatedTrackerChannel(message.guild, explicitChannel);
          if (!deliveryChannel) return reply(message, 'Invalid tracking channel', 'Choose a text channel in this server where the bot has View Channel, Send Messages and Embed Links permissions.', 0xef4444);
          trackerChannelId = deliveryChannel.id;
        } else {
          const defaultChannelId = String(config.tracking?.defaultChannelId || DEFAULT_TRACKING_CHANNEL_ID);
          deliveryChannel = await validatedTrackerChannel(message.guild, defaultChannelId);
          if (!deliveryChannel) {
            deliveryChannel = await validatedTrackerChannel(message.guild, message.channel.id);
            channelWarning = 'Default alert channel ' + defaultChannelId + ' could not be verified (text-channel access and View/Send/Embed permissions required). This tracker will fall back to the current channel.';
            if (!deliveryChannel) return reply(message, 'Tracking destination unavailable', channelWarning + ' The current channel is also missing a required permission.', 0xef4444);
          }
        }
      }
      getState().trackers.push({
        id: randomUUID(), guildId: message.guild.id, requesterId: message.author.id, playerName,
        forever, remaining: forever ? null : count, destination, channelId: trackerChannelId,
        sourceChannelId: message.channel.id,
        status: 'WATCHING / OFFLINE', createdAt: new Date().toISOString(),
      });
      await persist();
      recordAudit(message.client, { type: 'tracker-start', guildId: message.guild.id, action: 'track', executorId: message.author.id, playerName, destination, count: forever ? null : count }, { title: 'Player tracking started', description: '**' + playerName + '** · ' + destination.toUpperCase() + ' notifications requested by <@' + message.author.id + '>.', color: 0x23a55a });
      return reply(message, 'Player tracking started',
        'SK Live Radar is now watching this player.',
        channelWarning ? THEME.warning : THEME.success,
        [
          { name: 'Player', value: '`' + playerName + '`' },
          { name: 'Status', value: '`WATCHING / OFFLINE`' },
          { name: 'Duration', value: forever ? 'Unlimited' : '`' + count + '` join notification(s)' },
          { name: 'Delivery', value: destination.toUpperCase() },
          { name: 'Alert channel', value: deliveryChannel ? '<#' + deliveryChannel.id + '>' : destination === 'dm' ? 'Direct message' : 'Saved default channel' },
          ...(channelWarning ? [{ name: 'Notice', value: channelWarning }] : []),
        ]);
    }
    if (cmd.name === 'trackchannel') {
      const reference = String(cmd.args[0] || '').trim();
      const targetChannel = !reference || reference.toLowerCase() === 'reset' || reference.toLowerCase() === 'default'
        ? DEFAULT_TRACKING_CHANNEL_ID : reference;
      const selected = await validatedTrackerChannel(message.guild, targetChannel);
      if (!selected) return reply(message, 'Tracking channel rejected', 'Choose a text channel in this server where the bot has View Channel, Send Messages and Embed Links permissions. The saved default was not changed.', 0xef4444);
      config.tracking = { ...(config.tracking || {}), defaultChannelId: selected.id };
      await persist();
      return reply(message, 'Tracking channel updated', 'New trackers will use the verified alert destination.', THEME.success, [
        { name: 'Default destination', value: '<#' + selected.id + '>' },
        { name: 'Permissions', value: '`View Channel` · `Send Messages` · `Embed Links` verified' },
      ]);
    }
    if (cmd.name === 'tracklist') {
      const rows = getState().trackers.filter(item => item.guildId === message.guild.id);
      const trackerFields = rows.slice(0, 20).map((item, index) => ({
        name: (index + 1) + '  ·  ' + truncateText(item.playerName, 200),
        value: '**Status:** `' + String(item.status || 'WATCHING / OFFLINE') + '`  ·  **Limit:** ' +
          (item.forever ? 'Unlimited' : String(item.remaining) + ' remaining') +
          '\n**Delivery:** ' + String(item.destination || 'both').toUpperCase() +
          (item.channelId ? '  ·  <#' + item.channelId + '>' : ''),
        inline: false,
      }));
      return reply(message, 'Player trackers', rows.length
        ? 'Active watches for this server · showing ' + Math.min(rows.length, 20) + ' of ' + rows.length + '.'
        : 'No active player trackers are configured.', THEME.primary, trackerFields);
    }
    if (cmd.name === 'untrack') {
      const playerName = String(cmd.args[0] || '').trim();
      const normalized = normalizePlayerName(playerName);
      if (!normalized) return reply(message, 'Player name required', 'Use ' + config.prefix + 'untrack "PlayerName".', 0xef4444);
      const matches = getState().trackers.filter(item => item.guildId === message.guild.id && normalizePlayerName(item.playerName) === normalized);
      if (!matches.length) return reply(message, 'Tracker not found', 'No active tracker matches **' + playerName + '**.', 0x8b93ff);
      const privileged = administrator(message, config) || moderator(message, config);
      const removable = matches.filter(item => privileged || item.requesterId === message.author.id);
      if (!removable.length) return reply(message, 'Tracker access restricted', 'You can remove only trackers you created. A Moderator or Administrator can remove any server tracker.', 0xef4444);
      const removeIds = new Set(removable.map(item => item.id));
      const before = getState().trackers.length;
      getState().trackers = getState().trackers.filter(item => !removeIds.has(item.id));
      const removed = before - getState().trackers.length;
      await persist();
      recordAudit(message.client, { type: 'tracker-remove', guildId: message.guild.id, action: 'untrack', executorId: message.author.id, playerName, count: removed }, { title: 'Player tracking removed', description: '**' + playerName + '** · ' + removed + ' tracker(s) removed by <@' + message.author.id + '>.', color: 0xf59e0b });
      return reply(message, 'Player tracking removed', 'The matching tracker subscriptions have been removed.', THEME.success, [
        { name: 'Player', value: '`' + playerName + '`' },
        { name: 'Subscriptions removed', value: '`' + removed + '`' },
        { name: 'Scope', value: privileged ? 'All matching server trackers' : 'Your matching trackers' },
      ]);
    }
    if (cmd.name === 'leaderboard') {
      if (!communityAvailable) return reply(message, 'Leaderboard unavailable', 'Community statistics are not initialized yet.', THEME.danger);
      const type = String(cmd.args[0] || 'chat').toLowerCase();
      const requestedPeriod = String(cmd.args[1] || 'week').toLowerCase();
      const periodAliases = { d: 'day', day: 'day', w: 'week', week: 'week', weak: 'week', mo: 'month', month: 'month', y: 'year', year: 'year' };
      const period = periodAliases[requestedPeriod];
      if (!period) return reply(message, 'Leaderboard period', 'Choose d/day, w/week, mo/month, or y/year.', THEME.danger);
      if (!['chat', 'voice'].includes(type)) return reply(message, 'Leaderboard type', 'Choose chat or voice.', THEME.danger);
      let rows;
      try { rows = community.getLeaderboard(message.guild.id, type, period, Number(cmd.args[2]) || 10); }
      catch (error) { return reply(message, 'Leaderboard unavailable', error.message, THEME.danger); }
      const lines = rows.map((row, index) => {
        const member = message.guild.members.cache.get(row.userId);
        const label = member?.displayName || '<@' + row.userId + '>';
        const value = type === 'chat' ? row.value.toLocaleString('en-US') + ' messages' : formatVoiceDuration(row.value);
        return '**' + (index + 1) + '.** ' + label + ' — **' + value + '**';
      });
      const periodLabel = { day: 'Today', week: 'This week', month: 'This month', year: 'This year' }[period];
      return reply(message, type === 'chat' ? 'Chat leaderboard' : 'Voice leaderboard', lines.length ? '**' + periodLabel + '**\n' + lines.join('\n') : 'No ' + type + ' activity has been recorded for this period yet.', THEME.primary);
    }
    if (cmd.name === 'remindme') {
      if (!communityAvailable) return reply(message, 'Reminders unavailable', 'Reminder storage is not initialized yet.', THEME.danger);
      const duration = String(cmd.args[0] || '').trim();
      const reminderText = cmd.args.slice(1).join(' ').trim();
      try {
        const reminder = community.addReminder({ guildId: message.guild.id, channelId: message.channel.id, userId: message.author.id, duration, text: reminderText });
        const due = new Date(reminder.dueAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
        return reply(message, 'Reminder set', 'I will remind you in **' + duration + '**.\n**Reminder:** ' + reminderText + '\n**Due:** ' + due + '\nIf the channel is unavailable, I will try your DMs.', THEME.success);
      } catch (error) { return reply(message, 'Reminder not set', error.message, THEME.danger); }
    }
    if (cmd.name === 'afk') {
      if (!communityAvailable) return reply(message, 'AFK unavailable', 'Community status storage is not initialized yet.', THEME.danger);
      const reason = String(cmd.args.join(' ') || '').trim();
      if (['off', 'clear', 'back', 'return'].includes(reason.toLowerCase())) {
        const previous = community.clearAfk(message.guild.id, message.author.id);
        return reply(message, previous ? 'AFK cleared' : 'AFK was not set', previous ? 'Your AFK status has been removed.' : 'You did not have an AFK status.', THEME.success);
      }
      const status = community.setAfk(message.guild.id, message.author.id, reason || 'AFK');
      return reply(message, 'AFK enabled', 'Your status is now AFK. It will clear automatically when you send your next message.\n**Reason:** ' + status.reason, THEME.success);
    }
    if (cmd.name === 'newgamedetect') {
      const args = cmd.args || [];
      const enabled = ['on', 'enable', 'enabled', 'true', 'تشغيل'].includes(String(args[0] || '').toLowerCase());
      const current = config.newGameDetect || {};
      if (!enabled) {
        config.newGameDetect = { ...current, enabled: false };
        await persist();
        return reply(message, 'New-game detection disabled', 'No new-game alerts will be sent for this server.', THEME.warning);
      }

      const destination = String(args[1] || current.destination || 'channel').toLowerCase();
      if (!['channel', 'dm', 'both'].includes(destination)) {
        return reply(message, 'Invalid alert destination', 'Choose Channel, DM, or Both.', THEME.danger);
      }
      const channelOnlyMention = destination === 'channel' && ['@here', '@everyone', 'none'].includes(String(args[3] || '').toLowerCase()) ? args[3] : '';
      const rawMention = String(args[4] || channelOnlyMention || current.mention || '').trim().toLowerCase();
      const mention = rawMention === 'none' ? '' : rawMention;
      if (!['', '@here', '@everyone'].includes(mention)) {
        return reply(message, 'Invalid new-game mention', 'Choose no mention, @here, or @everyone.', THEME.danger);
      }
      const wantsChannel = destination === 'channel' || destination === 'both';
      const wantsDM = destination === 'dm' || destination === 'both';
      const channelMention = message.mentions?.channels?.first?.() || null;
      const recipientMention = message.mentions?.users?.first?.() || null;
      const channelArgument = String(args[2] || '').replace(/[<#>]/gu, '');
      const recipientArgument = String(args[3] || '').replace(/[<@!>]/gu, '');
      const channelId = wantsChannel
        ? channelArgument || channelMention?.id || current.channelId || String(message.channel?.id || '')
        : '';
      const recipientId = wantsDM
        ? recipientArgument || recipientMention?.id || current.recipientId || String(message.author.id)
        : '';

      let channel = null;
      if (wantsChannel) {
        if (!/^\d{17,22}$/u.test(channelId)) {
          return reply(message, 'New-game channel required', 'Select a text channel with /newgamedetect or use !newgamedetect on channel #channel.', THEME.danger);
        }
        channel = message.guild.channels.cache.get(channelId) ||
          await message.guild.channels.fetch(channelId).catch(() => null);
        if (!channel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) || !channel.isTextBased()) {
          return reply(message, 'Invalid alert channel', 'Choose a server text or announcement channel.', THEME.danger);
        }
        const botMember = message.guild.members.me ||
          await message.guild.members.fetch(message.client.user.id).catch(() => null);
        const permissions = botMember ? channel.permissionsFor(botMember) : null;
        if (!permissions?.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ])) {
          return reply(message, 'Alert channel permissions missing', 'The bot needs View Channel, Send Messages, and Embed Links in the selected channel.', THEME.danger);
        }
      }

      let recipientUser = null;
      if (wantsDM) {
        if (!/^\d{17,20}$/u.test(recipientId)) {
          return reply(message, 'DM recipient required', 'Choose a server member for DM delivery.', THEME.danger);
        }
        const recipientMember = recipientId === message.author.id
          ? message.member
          : message.guild.members.cache.get(recipientId) || await message.guild.members.fetch(recipientId).catch(() => null);
        if (!recipientMember || recipientMember.user?.bot) {
          return reply(message, 'Invalid DM recipient', 'The selected DM recipient must be a non-bot member of this server.', THEME.danger);
        }
        recipientUser = recipientMember.user || await message.client.users.fetch(recipientId).catch(() => null);
        if (!recipientUser || recipientUser.bot) {
          return reply(message, 'Invalid DM recipient', 'The selected DM recipient is not available.', THEME.danger);
        }
      }

      const setupNotice = embed(
        'New-game detection configured',
        'This destination is verified. SK Moderator will notify you when a new live room first appears after activation.',
        THEME.success,
        message.client,
        [{ name: 'Delivery', value: destination.toUpperCase() }]
      );
      try {
        if (channel) await channel.send({ embeds: [setupNotice], allowedMentions: { parse: [] } });
        if (recipientUser) await recipientUser.send({ embeds: [setupNotice], allowedMentions: { parse: [] } });
      } catch (error) {
        return reply(message, 'New-game alerts not enabled', 'The setup test could not be delivered, so the previous settings were kept. ' + friendlyDiscordError(error), THEME.danger);
      }

      config.newGameDetect = {
        ...current,
        enabled: true,
        destination,
        channelId: wantsChannel ? channelId : '',
        recipientId: wantsDM ? recipientId : '',
        mention,
      };
      await persist();
      const channelLabel = channel ? '<#' + channelId + '>' : 'Not used';
      const recipientLabel = recipientUser ? '<@' + recipientId + '>' : 'Not used';
      return reply(
        message,
        'New-game detection enabled',
        'Delivery: ' + destination.toUpperCase() + '\nChannel: ' + channelLabel + '\nDM recipient: ' + recipientLabel + '\n\nThe setup test was delivered. Future alerts are sent only for rooms first detected after activation.',
        THEME.success
      );
    }
    if (cmd.name === 'prefix') { const value = String(cmd.args[0] || '').trim(); if (!/^[^\s]{1,3}$/u.test(value)) return reply(message, 'Invalid prefix', 'Use one to three non-space characters, for example `!`, `?`, or `sk!`.', 0xef4444); config.prefix = value; await persist(); return reply(message, 'Prefix updated', `The server prefix is now **${value}**.`, 0x23a55a); }
    if (cmd.name === 'alias') {
      const requestedCommand = String(cmd.args[0] || '').toLowerCase();
      const canonical = aliases[requestedCommand] ? requestedCommand : commandMap.get(requestedCommand) || requestedCommand;
      const aliasValue = String(cmd.args[1] || '').trim();
      const action = String(cmd.args[2] || 'add').toLowerCase() === 'remove' ? 'remove' : 'add';
      try {
        config.aliases = action === 'remove'
          ? removeCustomAlias(config.aliases || {}, canonical, aliasValue, aliases)
          : addCustomAlias(config.aliases || {}, canonical, aliasValue, aliases);
        await persist();
        return reply(message, action === 'add' ? 'Alias Registered' : 'Alias Removed',
          action === 'add'
            ? '**' + aliasValue + '** now executes **' + canonical + '** with or without the server prefix. Example: ' + aliasValue + ' 20.'
            : '**' + aliasValue + '** no longer executes **' + canonical + '**.',
          action === 'add' ? 0x23a55a : 0xef4444);
      } catch (error) {
        return reply(message, 'Alias Configuration Rejected', error.message, 0xef4444);
      }
    }
    if (cmd.name === 'announce') {
      let request;
      try { request = parseAnnouncementArgs(cmd.args); }
      catch (error) { return reply(message, 'Announcement Rejected', error.message, 0xef4444); }
      const mentions = mentionIdsFromText(request.content);
      const payload = { content: request.content, allowedMentions: buildAllowedMentions({ ...mentions, allowMassMentions: request.massMentions }) };
      try {
        if (request.destination === 'channel') {
          const destination = channelFor(message.guild, request.targetId);
          if (!destination?.isTextBased() || destination.guildId !== message.guild.id) return reply(message, 'Invalid Announcement Channel', 'Choose a text channel belonging to this server.', 0xef4444);
          await destination.send(payload);
          recordAudit(message.client, { type: 'announcement', guildId: message.guild.id, action: 'channel-announcement', executorId: message.author.id, channelId: destination.id, massMentions: request.massMentions }, {
            title: 'Administrator Announcement', description: 'Delivered to <#' + destination.id + '> by <@' + message.author.id + '>.', color: 0x941b2b,
          });
          return reply(message, 'Announcement Delivered', 'Your message was sent to <#' + destination.id + '>.', 0x23a55a);
        }
        const recipientUser = await message.client.users.fetch(request.targetId);
        const dm = await sendSafeDM(recipientUser, payload);
        if (!dm.sent) return reply(message, 'Announcement Not Delivered', 'Discord could not deliver this DM (' + dm.status + '). The recipient may have DMs disabled.', 0xef4444);
        recordAudit(message.client, { type: 'announcement', guildId: message.guild.id, action: 'direct-announcement', executorId: message.author.id, recipientId: recipientUser.id, massMentions: request.massMentions }, {
          title: 'Administrator Direct Message', description: 'Delivered to **' + (recipientUser.tag || recipientUser.username) + '** by <@' + message.author.id + '>.', color: 0x941b2b,
        });
        return reply(message, 'Announcement Delivered', 'Your message was delivered to **' + (recipientUser.tag || recipientUser.username) + '**.', 0x23a55a);
      } catch (error) {
        return reply(message, 'Announcement Delivery Failed', friendlyDiscordError(error), 0xef4444);
      }
    }
  };
  runCommand = async (message, source) => {
    const startedAt = performance.now();
    message.commandStartedAt = startedAt;
    try {
      return await executeCommand(message);
    } catch (error) {
      incrementCounter('command.errors');
      throw error;
    } finally {
      const durationMs = performance.now() - startedAt;
      recordTiming(source === 'slash' ? 'command.slash' : 'command.prefix', durationMs);
      const commandName = source === 'slash' ? message.commandName : message.performanceCommandName;
      if (commandName) recordTiming('command.' + commandName, durationMs);
    }
  };
  client.on('interactionCreate', async interaction => {
    if (interaction.isButton?.() && interaction.customId === 'sk-tracker-copy-link') {
      const gameLinkField = interaction.message?.embeds
        ?.flatMap(card => card.fields || [])
        .find(field => field.name === 'GAME LINK');
      const gameUrl = extractVerifiedGameLink(gameLinkField?.value);
      const payload = gameUrl
        ? {
            content: 'Copy the game link below:',
            allowedMentions: { parse: [] },
            flags: MessageFlags.Ephemeral,
          }
        : {
            content: 'This tracker notice does not contain a verified game link.',
            allowedMentions: { parse: [] },
            flags: MessageFlags.Ephemeral,
          };
      if (gameUrl) {
        const fence = String.fromCharCode(96).repeat(3);
        payload.content += '\n' + fence + '\n' + gameUrl + '\n' + fence;
      }
      await interaction.reply(payload).catch(() => {});
      return;
    }
    if (interaction.isButton?.() && (interaction.customId.startsWith('sk-repair-fix:') || interaction.customId.startsWith('sk-repair-approve:') || interaction.customId.startsWith('sk-repair-reject:'))) {
      if (aiAssistant) {
        try { await aiAssistant.handleInteraction(interaction); }
        catch (error) {
          console.error('[SK Self-repair] Button handler failed:', error?.message || 'unknown error');
          const payload = { content: 'Self-repair could not process this owner action.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
          if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
          else await interaction.reply(payload).catch(() => {});
        }
      } else {
        await interaction.reply({ content: 'Self-repair is unavailable. No code change was made.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      }
      return;
    }
    if (interaction.isButton?.() && (interaction.customId.startsWith('sk-ai-confirm:') || interaction.customId.startsWith('sk-ai-cancel:'))) {
      if (aiAssistant) {
        try { await aiAssistant.handleInteraction(interaction); }
        catch (error) {
          console.error('[SK AI] Confirmation failed:', error?.message || 'unknown error');
          const payload = { content: 'SK AI could not process this confirmation.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
          if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
          else await interaction.reply(payload).catch(() => {});
        }
      } else await interaction.reply({ content: 'SK AI is unavailable or this confirmation has expired.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('sk-help:')) {
      const ownerId = interaction.customId.slice('sk-help:'.length);
      if (interaction.user.id !== ownerId) {
        await interaction.reply({ content: 'This command menu belongs to another user.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
        return;
      }
      await interaction.update(helpPayload(interaction.values[0], guildConfig(interaction.guildId), ownerId, interaction.guild, interaction.client)).catch(async () => {
        if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: 'This menu has expired. Run /help again.', flags: MessageFlags.Ephemeral }).catch(() => {});
      });
      return;
    }
    if (!interaction.isChatInputCommand() || !interaction.guild || interaction.user.bot) return;
    if (interaction.commandName === 'ai' || interaction.commandName === 'ai-settings' || interaction.commandName === 'ai-access' || interaction.commandName === 'ai-doctor') {
      if (aiAssistant) {
        try { await aiAssistant.handleInteraction(interaction); }
        catch (error) {
          console.error('[SK AI] Slash handler failed:', error?.message || 'unknown error');
          const payload = { content: 'SK AI is temporarily unavailable.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
          if (interaction.deferred || interaction.replied) await interaction.editReply(payload).catch(() => {});
          else await interaction.reply(payload).catch(() => {});
        }
      } else await interaction.reply({ content: 'SK AI is disabled or temporarily unavailable.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
    const receivedAt = performance.now();
    try {
      const acknowledged = await deferInteraction(interaction, MessageFlags.Ephemeral);
      if (acknowledged) recordTiming('interaction.ack', performance.now() - receivedAt);
      const actorMember = interaction.guild.members.cache.get(interaction.user.id)
        || await interaction.guild.members.fetch(interaction.user.id);
      const message = await interactionAsMessage(interaction, actorMember);
      await runCommand(message, 'slash');
    } catch (error) {
      incrementCounter('interaction.errors');
      if (!interaction.deferred && !interaction.replied) incrementCounter('interaction.ack_errors');
      console.error('[SK Command] Slash handler failed:', error);
      void aiAssistant?.recordRuntimeError(error, 'discord-slash-command', interaction.guild.id);
      const payload = { embeds: [embed('Command failed', friendlyDiscordError(error), 0xef4444)] };
      await replyToInteraction(interaction, payload, MessageFlags.Ephemeral).catch(() => {});
    } finally {
      recordTiming('interaction.total', performance.now() - receivedAt);
    }
  });
  client.on('guildMemberAdd', member => recordAudit(client, { type: 'member-join', guildId: member.guild.id, userId: member.id }, { kind: 'members', title: 'Member joined', description: `<@${member.id}> joined the server.`, color: 0x23a55a }));
  client.on('guildMemberRemove', member => recordAudit(client, { type: 'member-leave', guildId: member.guild.id, userId: member.id }, { kind: 'members', title: 'Member left', description: `**${member.user?.tag || member.id}** left the server.`, color: 0xef4444 }));
  client.on('messageDelete', message => message.guild && recordAudit(client, { type: 'message-delete', guildId: message.guild.id, channelId: message.channelId, authorId: message.author?.id }, { kind: 'messages', title: 'Message deleted', description: `A message was deleted in <#${message.channelId}>.`, color: 0xef4444 }));
  client.on('messageUpdate', (before, after) => before.guild && before.content !== after.content && recordAudit(client, { type: 'message-edit', guildId: before.guild.id, channelId: before.channelId, authorId: before.author?.id }, { kind: 'messages', title: 'Message edited', description: `A message was edited in <#${before.channelId}>.`, color: 0xf59e0b }));
  client.on('userUpdate', async (before, after) => {
    const oldUrl = before.displayAvatarURL({ extension: 'png', size: 256 });
    const newUrl = after.displayAvatarURL({ extension: 'png', size: 256 });
    if (oldUrl === newUrl) return;
    const dir = path.join(dataRoot, 'avatar-cache');
    await mkdir(dir, { recursive: true });
    for (const [label, url] of [['old', oldUrl], ['new', newUrl]]) { const response = await fetch(url).catch(() => null); if (response?.ok) await writeFile(path.join(dir, `${after.id}-${Date.now()}-${label}.png`), Buffer.from(await response.arrayBuffer())); }
    for (const guild of client.guilds.cache.values()) if (guild.members.cache.has(after.id)) recordAudit(client, { type: 'avatar-change', guildId: guild.id, userId: after.id }, { kind: 'avatars', title: 'Avatar changed', description: `<@${after.id}> · ${after.id}\nOld and new avatar snapshots saved to the bot cache.`, color: 0x8b93ff });
  });
  return {
    client,
    recordRuntimeError(error, source = 'discord-runtime', guildId = null) {
      return aiAssistant?.recordRuntimeError(error, source, guildId) || null;
    },
    async login(token) { await client.login(token); },
    async destroy() {
      if (trackerTimer) clearInterval(trackerTimer);
      trackerTimer = undefined;
      if (communityAvailable) await community.stop();
      aiAssistant?.close();
      aiAssistant = undefined;
      await closeStateStore();
      return client.destroy();
    }
  };
}
