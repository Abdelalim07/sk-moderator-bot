import { Client, GatewayIntentBits, Partials, EmbedBuilder, PermissionsBitField, SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder, ChannelType } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getState, guildConfig, persist, addLog, dataRoot } from './storage.mjs';
import { startTracker } from './tracker.mjs';
import { isModerator, isAdmin, isCommandAllowed, targetSafetyError, sendSafeDM, friendlyDiscordError } from './policy.mjs';
import { parseCommand, addCustomAlias, removeCustomAlias } from './command-parser.mjs';
import { buildAllowedMentions, parseAnnouncementArgs, mentionIdsFromText, mentionableToken } from './announcement.mjs';
import { isDuelAuthorized, grantDuelAccess, revokeDuelAccess, listDuelAccess } from './duel-access.mjs';
import { hostFleetDuel, resolveDuelPreset } from './fleet-duel.mjs';

const aliases = {
  help: ['help', 'مساعدة'], ban: ['ban', 'حظر', 'باند'], unban: ['unban'], kick: ['kick', 'طرد'],
  mute: ['mute', 'timeout', 'اسكات'], unmute: ['unmute'], warn: ['warn', 'تحذير'], warnings: ['warnings', 'تحذيرات'],
  removewarn: ['removewarn', 'unwarn', 'حذف-تحذير', 'ازالة-تحذير'], clear: ['clear', 'مسح'], lock: ['lock', 'قفل'],
  unlock: ['unlock', 'فتح'], slowmode: ['slowmode', 'بطء'], nick: ['nick', 'اسم'], role: ['role', 'رتبة'],
  move: ['move', 'نقل'], track: ['track', 'تتبع'], tracklist: ['tracklist'],
  newgamedetect: ['newgamedetect', 'كشف-لعبة'], prefix: ['prefix', 'بادئة'], alias: ['alias', 'اختصار'],
  announce: ['announce', 'broadcast', 'اعلان'], duel: ['duel']
};
const commandMap = new Map(Object.entries(aliases).flatMap(([name, values]) => values.map(value => [value, name])));
const slashCommands = [
  new SlashCommandBuilder().setName('help').setDescription('Show SK Moderator commands'),
  new SlashCommandBuilder().setName('ban').setDescription('Ban a member').addUserOption(option => option.setName('user').setDescription('Member to ban').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('unban').setDescription('Unban a user ID').addStringOption(option => option.setName('user_id').setDescription('User ID').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('kick').setDescription('Kick a member').addUserOption(option => option.setName('user').setDescription('Member to kick').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('mute').setDescription('Timeout a member').addUserOption(option => option.setName('user').setDescription('Member to mute').setRequired(true)).addIntegerOption(option => option.setName('minutes').setDescription('Minutes').setMinValue(1).setMaxValue(40320)).addStringOption(option => option.setName('reason').setDescription('Reason')),
  new SlashCommandBuilder().setName('unmute').setDescription('Remove a timeout').addUserOption(option => option.setName('user').setDescription('Member to unmute').setRequired(true)),
  new SlashCommandBuilder().setName('warn').setDescription('Warn a member').addUserOption(option => option.setName('user').setDescription('Member to warn').setRequired(true)).addStringOption(option => option.setName('reason').setDescription('Reason').setRequired(true)),
  new SlashCommandBuilder().setName('warnings').setDescription('Show a member warning history').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)),
  new SlashCommandBuilder().setName('removewarn').setDescription('Remove a warning').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addIntegerOption(option => option.setName('number').setDescription('Warning number').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder().setName('clear').setDescription('Delete recent messages').addIntegerOption(option => option.setName('amount').setDescription('1-100 messages').setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName('lock').setDescription('Lock the current channel'),
  new SlashCommandBuilder().setName('unlock').setDescription('Unlock the current channel'),
  new SlashCommandBuilder().setName('slowmode').setDescription('Set channel slowmode').addIntegerOption(option => option.setName('seconds').setDescription('0-21600 seconds').setMinValue(0).setMaxValue(21600)),
  new SlashCommandBuilder().setName('nick').setDescription('Change a member nickname').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addStringOption(option => option.setName('nickname').setDescription('New nickname')),
  new SlashCommandBuilder().setName('role').setDescription('Add or remove a role').addStringOption(option => option.setName('action').setDescription('Action').setRequired(true).addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' })).addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addRoleOption(option => option.setName('role').setDescription('Role').setRequired(true)),
  new SlashCommandBuilder().setName('move').setDescription('Move a member to a voice channel').addUserOption(option => option.setName('user').setDescription('Member').setRequired(true)).addChannelOption(option => option.setName('channel').setDescription('Voice channel').setRequired(true)),
  new SlashCommandBuilder().setName('track').setDescription('Track a player and choose alert destinations').addStringOption(option => option.setName('player').setDescription('Exact in-game player name').setRequired(true)).addStringOption(option => option.setName('duration').setDescription('forever or notification count')).addStringOption(option => option.setName('destination').setDescription('Alert delivery destination').addChoices({ name: 'Channel', value: 'channel' }, { name: 'DM', value: 'dm' }, { name: 'Both', value: 'both' })).addChannelOption(option => option.setName('destination_channel').setDescription('Text channel for alerts').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  new SlashCommandBuilder().setName('tracklist').setDescription('Show active player trackers'),
  new SlashCommandBuilder().setName('newgamedetect').setDescription('Enable or disable new-game alerts').addBooleanOption(option => option.setName('enabled').setDescription('Enable detection').setRequired(true)),
  new SlashCommandBuilder().setName('prefix').setDescription('Change the server command prefix').addStringOption(option => option.setName('value').setDescription('One or more prefix characters').setRequired(true).setMinLength(1).setMaxLength(3)),
  new SlashCommandBuilder().setName('alias').setDescription('Add or remove a command alias').addStringOption(option => option.setName('command').setDescription('Command name').setRequired(true)).addStringOption(option => option.setName('alias').setDescription('Alias text').setRequired(true)).addStringOption(option => option.setName('action').setDescription('Add or remove').addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' })),
  new SlashCommandBuilder().setName('announce').setDescription('Send an administrator announcement').addStringOption(option => option.setName('destination').setDescription('Delivery destination').setRequired(true).addChoices({ name: 'Channel', value: 'channel' }, { name: 'Direct message', value: 'dm' })).addStringOption(option => option.setName('message').setDescription('Announcement text').setRequired(true).setMaxLength(2000)).addChannelOption(option => option.setName('channel').setDescription('Destination text channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addUserOption(option => option.setName('recipient').setDescription('DM recipient')).addMentionableOption(option => option.setName('mention').setDescription('Optional user or role to mention')).addBooleanOption(option => option.setName('mass_mentions').setDescription('Explicitly allow @here and @everyone')),
  new SlashCommandBuilder().setName('duel').setDescription('Host SK Fleet Duel presets from Discord')
    .addSubcommand(sub => sub.setName('host').setDescription('Host an SK Fleet Duel preset').addStringOption(option => option.setName('room').setDescription('Fleet Duel preset').setRequired(true).addChoices({ name: 'EU-1 Europe', value: 'EU-1' }, { name: 'NA-1 America', value: 'NA-1' }, { name: 'AS-1 Asia', value: 'AS-1' })))
    .addSubcommand(sub => sub.setName('info').setDescription('Show available Duel presets'))
    .addSubcommandGroup(group => group.setName('access').setDescription('Owner-managed Duel hosting permissions')
      .addSubcommand(sub => sub.setName('grant').setDescription('Grant a user or role permission to host').addMentionableOption(option => option.setName('target').setDescription('User or role').setRequired(true)))
      .addSubcommand(sub => sub.setName('revoke').setDescription('Revoke a user or role hosting permission').addMentionableOption(option => option.setName('target').setDescription('User or role').setRequired(true)))
      .addSubcommand(sub => sub.setName('list').setDescription('List authorized Duel hosts'))),
].map(command => command.toJSON());
const parse = (message, config) => parseCommand(message.content, config, aliases);
const embed = (title, description, color = 0x09090b) => new EmbedBuilder()
  .setAuthor({ name: 'SK MODERATOR • SHADOW KINGS' })
  .setTitle(title)
  .setDescription(description)
  .setColor(Number.isInteger(color) ? color : 0x09090b)
  .setTimestamp()
  .setFooter({ text: 'SK Moderator • Dev by Abdelalim' });
const reply = (message, title, description, color) => message.reply({ embeds: [embed(title, description, color)] }).catch(() => message.channel.send({ embeds: [embed(title, description, color)] }));
const helpCategories = {
  overview: {
    title: 'Command Center',
    description: config => '**SHADOW KINGS / OPERATIONS**\nA unified command surface for moderation, server control and SK live radar.\n\n**Prefix:** **' + config.prefix + '**\n**Access tiers:** Public utilities · Configured Moderators · Configured Administrators.',
    fields: [
      { name: 'Moderation', value: 'Member safety and moderation workflows.' },
      { name: 'SK Radar', value: 'Track player joins with channel, DM or dual delivery.' },
      { name: 'Administration', value: 'Restricted server announcements and configuration.' },
    ],
  },
  moderation: {
    title: 'Moderation Suite',
    description: 'ban · unban · kick · mute · unmute\nwarn · warnings · removewarn',
    fields: [{ name: 'Usage', value: '!ban @user [reason] · !mute @user 10 [reason] · !warn @user [reason]' }, { name: 'Access', value: 'Configured Moderators or native Manage Server access. Target and bot role hierarchy is enforced.' }],
  },
  members: {
    title: 'Members & Channels',
    description: 'clear · lock · unlock · slowmode\nnick · role · move',
    fields: [{ name: 'Usage', value: '!clear 20 · !nick @user New Name · !role add @user @role' }, { name: 'Access', value: 'Configured Moderators and members with the required Discord permissions.' }],
  },
  tracking: {
    title: 'SK Tracking & Radar',
    description: 'track · tracklist · newgamedetect',
    fields: [{ name: 'Usage', value: '!track "Player" forever dm\n!track "Player" 3 channel #alerts\n!track "Player" forever both #alerts' }, { name: 'Access', value: 'track and tracklist are available to server members. newgamedetect is a Moderator-level server setting. Notifications are delivered to the tracker owner and selected channel.' }],
  },
  admin: {
    title: 'Admin & Announcements',
    description: 'announce · broadcast',
    fields: [{ name: 'Usage', value: '!announce channel #news Message here\n!announce dm @user Private message\nAdd --mass to explicitly enable @here / @everyone.' }, { name: 'Access', value: 'Server owner, native Administrator, or a role configured under Administrator Roles. Moderator access alone is insufficient.' }],
  },
  settings: {
    title: 'Server Configuration',
    description: 'prefix · alias · newgamedetect',
    fields: [{ name: 'Usage', value: '!prefix ? · !alias clear Cls add · !alias clear Cls remove' }, { name: 'Alias behavior', value: 'A configured alias also works without a prefix: Cls 20.' }, { name: 'Access', value: 'Configured Moderators or members with Manage Server access.' }],
  },
};
function helpPayload(category, config, ownerId) {
  const selected = helpCategories[category] || helpCategories.overview;
  const menu = new StringSelectMenuBuilder()
    .setCustomId('sk-help:' + ownerId)
    .setPlaceholder('Browse command categories')
    .addOptions(
      { label: 'Overview', value: 'overview', description: 'Command center overview' },
      { label: 'Moderation', value: 'moderation', description: 'Moderation and member safety' },
      { label: 'Members & Channels', value: 'members', description: 'Member and channel operations' },
      { label: 'SK Tracking & Radar', value: 'tracking', description: 'Player tracking and game alerts' },
      { label: 'Admin & Announcements', value: 'admin', description: 'Administrator-only announcements' },
      { label: 'Server Configuration', value: 'settings', description: 'Prefix, aliases and server settings' },
    )
    .setMinValues(1)
    .setMaxValues(1);
  const card = new EmbedBuilder()
    .setAuthor({ name: 'SK MODERATOR  /  SHADOW KINGS' })
    .setTitle('SK  /  ' + selected.title)
    .setDescription(typeof selected.description === 'function' ? selected.description(config) : selected.description)
    .setColor(0x941b2b)
    .addFields(selected.fields.map(field => ({ name: field.name, value: field.value, inline: false })))
    .setTimestamp()
    .setFooter({ text: 'DEV BY ABDELALIM  •  PREMIUM COMMAND INTERFACE' });
  return { embeds: [card], components: [new ActionRowBuilder().addComponents(menu)] };
}
const helpReply = (message, config) => message.reply(helpPayload('overview', config, message.author.id)).catch(() => {});
const moderator = (message, config) => isModerator(message.member, config);
const administrator = (message, config) => isAdmin(message.member, config, message.guild?.ownerId);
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
  const normalized = String(reference).replace(/^#/, '');
  return guild.channels.cache.get(normalized) || guild.channels.cache.find(channel => channel.name === normalized);
};
async function sendAuditLog(client, guildId, kind, title, description, color = 0x8b93ff) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;
  const config = guildConfig(guildId);
  const channel = channelFor(guild, config.logChannels?.[kind] || config.logChannels?.all);
  if (channel?.isTextBased()) await channel.send({ embeds: [embed(title, description, color)] }).catch(() => {});
}
function recordAudit(client, entry, { kind = 'all', title = 'Audit event', description = '', color = 0x8b93ff } = {}) {
  addLog(entry);
  if (entry.guildId) void sendAuditLog(client, entry.guildId, kind, title, description, color);
}
async function punish(message, config, commandName, label, member, reason, operation) {
  if (!member) return reply(message, 'Target required', 'Mention a valid member or provide a valid member ID.', 0xef4444);
  const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
  const safetyError = targetSafetyError({
    actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId,
    requireBotHierarchy: ['ban', 'kick', 'mute', 'unmute'].includes(commandName),
  });
  if (safetyError) return reply(message, 'Action blocked', safetyError, 0xef4444);
  const safeReason = String(reason || 'No reason provided').trim().slice(0, 450) || 'No reason provided';
  try {
    await operation();
    const dm = await sendSafeDM(member, {
      embeds: [embed(`You were ${label}`, `Server: **${message.guild.name}**\nReason: ${safeReason}`, 0xf59e0b)],
    }, { enabled: config.dmPunishments !== false && config.commands?.[commandName]?.dm !== false });
    const dmStatus = dm.status === 'sent' ? 'delivered'
      : dm.status === 'disabled' ? 'disabled in server settings'
      : dm.status === 'recipient-unavailable' ? 'not delivered (recipient DMs closed)'
      : 'not delivered';
    recordAudit(message.client, {
      type: 'moderation', guildId: message.guild.id, action: label, executorId: message.author.id,
      targetId: member.id, reason: safeReason, dmStatus: dm.status,
    }, {
      kind: 'all', title: `${label} action`,
      description: `<@${member.id}> was ${label}.\n**Reason:** ${safeReason}\n**DM:** ${dmStatus}`,
      color: 0xf59e0b,
    });
    return reply(message, `${label} complete`,
      `${member.user.tag || member.user.username} was ${label}.\n**Reason:** ${safeReason}\n**DM notice:** ${dmStatus}.`,
      0x23a55a);
  } catch (error) {
    return reply(message, 'Action failed', friendlyDiscordError(error), 0xef4444);
  }
}

async function interactionAsMessage(interaction, actorMember) {
  const options = interaction.options;
  const user = options.getUser('user');
  const targetMember = user ? await interaction.guild.members.fetch(user.id).catch(() => null) : null;
  const role = options.getRole('role');
  const selectedChannel = options.getChannel('channel');
  const destinationChannel = options.getChannel('destination_channel');
  const recipient = options.getUser('recipient');
  const mentionable = options.getMentionable('mention');
  const duelTarget = interaction.commandName === 'duel' ? options.getMentionable('target') : null;
  const name = interaction.commandName;
  let args = [];
  if (['ban', 'kick', 'warn'].includes(name)) args = [targetMember?.id, options.getString('reason') || 'No reason provided'];
  else if (name === 'mute') args = [targetMember?.id, options.getInteger('minutes') || 10, options.getString('reason') || 'No reason provided'];
  else if (name === 'unban') args = [options.getString('user_id'), options.getString('reason') || 'No reason provided'];
  else if (['unmute', 'warnings'].includes(name)) args = [targetMember?.id];
  else if (name === 'removewarn') args = [targetMember?.id, options.getInteger('number')];
  else if (name === 'clear') args = [options.getInteger('amount') || 10];
  else if (name === 'slowmode') args = [options.getInteger('seconds') ?? 0];
  else if (name === 'nick') args = [targetMember?.id, options.getString('nickname') || ''];
  else if (name === 'role') args = [options.getString('action'), targetMember?.id];
  else if (name === 'move') args = [targetMember?.id];
  else if (name === 'track') args = [options.getString('player'), options.getString('duration') || 'forever', options.getString('destination') || 'both', destinationChannel?.id || ''];
  else if (name === 'newgamedetect') args = [options.getBoolean('enabled') ? 'on' : 'off'];
  else if (name === 'prefix') args = [options.getString('value')];
  else if (name === 'alias') args = [options.getString('command'), options.getString('alias'), options.getString('action') || 'add'];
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
    else args = [subcommand, options.getString('room') || ''];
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
    reply: payload => {
      const data = { ...payload, ephemeral: payload?.ephemeral ?? true };
      return interaction.replied || interaction.deferred ? interaction.followUp(data) : interaction.reply(data);
    },
  };
}
export function createDiscordBot({ onStatus = () => {} } = {}) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildPresences], partials: [Partials.User, Partials.Message, Partials.Channel] });
  let trackerTimer;
  const applyPresence = () => client.user?.setPresence({ status: 'dnd', activities: [{ name: 'Dev by Abdelalim', type: 0 }] });
  client.once('ready', async () => {
    applyPresence();
    for (const guild of client.guilds.cache.values()) {
      guildConfig(guild.id);
      await guild.commands.set(slashCommands).catch(() => {});
    }
    await persist();
    onStatus({ ready: true, username: client.user.tag, guilds: client.guilds.cache.size, status: 'online', discordPresence: 'dnd', activity: 'Dev by Abdelalim' });
    trackerTimer = startTracker({ client });
  });
  client.on('shardResume', () => applyPresence());
  let executeCommand;
  client.on('messageCreate', message => {
    void executeCommand(message).catch(error => {
      console.error('[SK Command] Prefix handler failed:', error);
      void reply(message, 'Command failed', friendlyDiscordError(error), 0xef4444);
    });
  });
  executeCommand = async message => {
    if (!message.guild || message.author.bot) return;
    const config = guildConfig(message.guild.id);
    const cmd = message.commandName ? { name: message.commandName, args: message.commandArgs || [] } : parse(message, config);
    if (!cmd) return;
    if (!aliases[cmd.name]) return reply(message, 'Unknown command', `Use **${config.prefix}help** to see available commands.`, 0xef4444);
    if (!allowed(message, config, cmd.name)) return reply(message, 'Command unavailable', 'This command is disabled or restricted by this server’s role/channel settings.', 0xef4444);
    if (config.commands?.[cmd.name]?.autoDelete && typeof message.delete === 'function') await message.delete().catch(() => {});
    if (cmd.name === 'help') return helpReply(message, config);
    if (cmd.name === 'duel') {
      const args = cmd.args || [];
      const owner = message.author.id === message.guild.ownerId;
      const section = String(args[0] || '').toLowerCase();
      if (section === 'info') return reply(message, 'SK FLEET DUEL PRESETS',
        '**EU-1** — Europe\n**NA-1** — America\n**AS-1** — Asia\n\nUse !duel host <preset> or /duel host.', 0x941b2b);
      if (section === 'access') {
        if (!owner) return reply(message, 'OWNER ONLY', 'Only this Discord server’s owner can grant, revoke, or list Duel hosting access.', 0xef4444);
        const action = String(args[1] || '').toLowerCase();
        const grants = listDuelAccess(config.duelAccess);
        if (action === 'list') {
          const users = grants.users.map(row => '<@' + row.id + '> · granted ' + (row.grantedAt || 'date unavailable')).join('\n') || 'None';
          const roles = grants.roles.map(row => '<@&' + row.id + '> · granted ' + (row.grantedAt || 'date unavailable')).join('\n') || 'None';
          return reply(message, 'DUEL HOST ACCESS', '**Permanent server owner**\n<@' + message.guild.ownerId + '>\n\n**Authorized users**\n' + users + '\n\n**Authorized roles**\n' + roles, 0x941b2b);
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
      if (section !== 'host') return reply(message, 'SK DUEL COMMANDS', '!duel host EU-1\n!duel access grant @user|@role\n!duel access revoke @user|@role\n!duel access list\n!duel info', 0x941b2b);
      const roleIds = message.member?.roles?.cache ? [...message.member.roles.cache.keys()] : [];
      if (!isDuelAuthorized({ guildOwnerId: message.guild.ownerId, userId: message.author.id, roleIds, access: config.duelAccess }))
        return reply(message, 'ACCESS DENIED', 'You are not authorized to host Fleet Duel rooms through SK Moderator. Contact the Discord server owner to request access.', 0xef4444);
      const preset = String(args[1] || '').trim().toUpperCase();
      if (!resolveDuelPreset(preset)) return reply(message, 'INVALID DUEL PRESET', 'Choose EU-1, NA-1, or AS-1. Use !duel info for details.', 0xef4444);
      const rateNow = Date.now();
      config.duelLaunchAttempts ||= {};
      const previous = config.duelLaunchAttempts[message.author.id];
      const replay = previous && previous.preset === preset && rateNow - previous.at < 7200000;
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
      const attempt = replay ? previous : { preset, key: randomUUID(), at: rateNow };
      config.duelLaunchAttempts[message.author.id] = attempt;
      await persist();
      try {
        const room = await hostFleetDuel({ preset, guildId: message.guild.id, discordUserId: message.author.id, requestId: attempt.key });
        delete config.duelLaunchAttempts[message.author.id];
        await persist();
        recordAudit(message.client, { type: 'duel-host', guildId: message.guild.id, executorId: message.author.id, preset, roomId: room.id, status: room.status }, {
          title: 'Fleet Duel hosted', description: '**' + preset + '** · ' + room.id + ' · requested by <@' + message.author.id + '>', color: 0x23a55a,
        });
        return reply(message, 'SK FLEET DUEL HOSTED', '**Preset:** ' + preset + '\n**Room:** ' + (room.name || preset) + '\n**Room ID:** ' + room.id + '\n**Status:** ' + room.status + '\n**Host:** <@' + message.author.id + '>\n**Join:** ' + room.invite + '\n\nThe Fleet backend confirmed the live room invitation.', 0x23a55a);
      } catch (error) {
        if (!error.uncertain && error.status !== 504) { delete config.duelLaunchAttempts[message.author.id]; await persist(); }
        recordAudit(message.client, { type: 'duel-host', guildId: message.guild.id, executorId: message.author.id, preset, status: 'failed', code: error.code || 'HOST_FAILED' }, {
          title: 'Fleet Duel hosting failed', description: '**' + preset + '** · requested by <@' + message.author.id + '> · ' + (error.code || 'HOST_FAILED'), color: 0xef4444,
        });
        return reply(message, 'DUEL HOSTING FAILED', (error.message || 'The Fleet hosting service is unavailable.') + '\n\n' + (error.uncertain || error.status === 504 ? 'The result may be uncertain. Re-run the same preset shortly to safely reuse the request ID; check Hosted Rooms before choosing another preset.' : 'No successful hosting confirmation was received.'), 0xef4444);
      }
    }

    if (cmd.name === 'announce') {
      if (!administrator(message, config)) return reply(message, 'Access Restricted', 'This command is limited to the server owner, native Administrators, and configured Administrator Roles.', 0xef4444);
    } else if (!moderator(message, config) && !['track', 'tracklist', 'duel'].includes(cmd.name)) {
      return reply(message, 'Moderator Access Required', 'You need a configured Moderator role or Manage Server permission to use this command.', 0xef4444);
    }
    const member = await target(message, cmd.args[0]);
    if (cmd.name === 'ban') return punish(message, config, 'ban', 'ban', member, why(cmd.args), () => member.ban({ reason: why(cmd.args) }));
    if (cmd.name === 'kick') return punish(message, config, 'kick', 'kick', member, why(cmd.args), () => member.kick(why(cmd.args)));
    if (cmd.name === 'mute') { const minutes = Math.min(40320, Math.max(1, Number(cmd.args[1]) || 10)); const reason = cmd.args.slice(2).join(' ') || 'No reason provided'; return punish(message, config, 'mute', 'muted', member, reason, () => member.timeout(minutes * 60000, reason)); }
    if (cmd.name === 'unmute') return punish(message, config, 'unmute', 'unmuted', member, 'Manual unmute', () => member.timeout(null));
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
      const safetyError = targetSafetyError({ actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId, requireBotHierarchy: false });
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
      const safetyError = targetSafetyError({ actor: message.member, target: member, guildOwnerId: message.guild.ownerId, requireBotHierarchy: false });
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
    if (cmd.name === 'clear') { const amount = Math.min(100, Math.max(1, Number(cmd.args[0]) || 10)); const deleted = await message.channel.bulkDelete(amount, true); const count = deleted?.size ?? amount; recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'clear', executorId: message.author.id, amount: count }, { title: 'Messages cleared', description: `Deleted **${count}** messages in <#${message.channel.id}>.`, color: 0x23a55a }); return reply(message, 'Messages cleared', `Deleted **${count}** messages.`, 0x23a55a); }
    if (cmd.name === 'lock' || cmd.name === 'unlock') { const locked = cmd.name === 'lock'; await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: !locked }); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: cmd.name, executorId: message.author.id }, { title: locked ? 'Channel locked' : 'Channel unlocked', description: `#${message.channel.name} is now ${locked ? 'read-only' : 'open'}.`, color: locked ? 0xef4444 : 0x23a55a }); return reply(message, locked ? 'Channel locked' : 'Channel unlocked', `#${message.channel.name} is now ${locked ? 'read-only' : 'open'}.`, locked ? 0xef4444 : 0x23a55a); }
    if (cmd.name === 'slowmode') { const seconds = Math.min(21600, Math.max(0, Number(cmd.args[0]) || 0)); await message.channel.setRateLimitPerUser(seconds); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'slowmode', executorId: message.author.id, seconds }, { title: 'Slowmode updated', description: `${seconds} second(s) per user in <#${message.channel.id}>.`, color: 0x8b93ff }); return reply(message, 'Slowmode updated', `${seconds} second(s) per user.`, 0x8b93ff); }
    if (cmd.name === 'nick') { if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444); const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null); const safetyError = targetSafetyError({ actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId, requireBotHierarchy: true }); if (safetyError) return reply(message, 'Nickname change blocked', safetyError, 0xef4444); await member.setNickname(cmd.args.slice(1).join(' ') || null); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'nick', executorId: message.author.id, targetId: member.id }, { title: 'Nickname updated', description: `Nickname updated for <@${member.id}>.`, color: 0x23a55a }); return reply(message, 'Nickname updated', `${member.user.tag || member.user.username} has a new nickname.`, 0x23a55a); }
    if (cmd.name === 'role') { const action = ['remove', 'del'].includes(cmd.args[0]?.toLowerCase()) ? 'remove' : 'add'; const role = message.mentions.roles.first(); if (!member || !role) return reply(message, 'Role syntax', `Use **${config.prefix}role add/remove @user @role**.`, 0xef4444); const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null); const safetyError = targetSafetyError({ actor: message.member, target: member, botMember, guildOwnerId: message.guild.ownerId, requireBotHierarchy: true }); if (safetyError) return reply(message, 'Role change blocked', safetyError, 0xef4444); if (role.position >= (message.member.roles.highest?.position ?? -1) && message.member.id !== message.guild.ownerId) return reply(message, 'Role change blocked', 'You cannot manage a role equal to or above your highest role.', 0xef4444); if (role.position >= (botMember?.roles.highest?.position ?? -1)) return reply(message, 'Role change blocked', 'Move the SK Moderator role above the selected role first.', 0xef4444); await member.roles[action](role); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: `role-${action}`, executorId: message.author.id, targetId: member.id, roleId: role.id }, { title: action === 'add' ? 'Role added' : 'Role removed', description: `${role.name} ${action === 'add' ? 'added to' : 'removed from'} <@${member.id}>.`, color: 0x23a55a }); return reply(message, action === 'add' ? 'Role added' : 'Role removed', `${role.name} ${action === 'add' ? 'added to' : 'removed from'} ${member.user.tag || member.user.username}.`, 0x23a55a); }
    if (cmd.name === 'move') { const voice = message.mentions.channels.find(channel => channel.isVoiceBased()); if (!member || !voice) return reply(message, 'Voice move syntax', `Use **${config.prefix}move @user #voice-channel**.`, 0xef4444); const safetyError = targetSafetyError({ actor: message.member, target: member, guildOwnerId: message.guild.ownerId, requireBotHierarchy: false }); if (safetyError) return reply(message, 'Voice move blocked', safetyError, 0xef4444); await member.voice.setChannel(voice); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'voice-move', executorId: message.author.id, targetId: member.id, channelId: voice.id }, { title: 'Member moved', description: `<@${member.id}> moved to <#${voice.id}>.`, color: 0x23a55a }); return reply(message, 'Member moved', `${member.user.tag || member.user.username} → ${voice.name}.`, 0x23a55a); }
    if (cmd.name === 'track') {
      const playerName = String(cmd.args[0] || '').trim();
      if (!playerName) return reply(message, 'Player name required', 'Use ' + config.prefix + 'track "PlayerName" [forever|count] [channel|dm|both] [#channel].', 0xef4444);
      const duration = String(cmd.args[1] || 'forever').toLowerCase();
      const forever = duration === 'forever';
      const count = Number(duration);
      if (!forever && (!Number.isInteger(count) || count < 1 || count > 1000)) return reply(message, 'Invalid tracking duration', 'Use forever or a notification count from 1 to 1,000.', 0xef4444);
      const destination = String(cmd.args[2] || 'both').toLowerCase();
      if (!['channel', 'dm', 'both'].includes(destination)) return reply(message, 'Invalid destination', 'Choose channel, dm, or both.', 0xef4444);
      const channelRef = cmd.args[3] || message.channel.id;
      let deliveryChannel = null;
      if (destination !== 'dm') {
        deliveryChannel = channelFor(message.guild, channelRef);
        if (!deliveryChannel?.isTextBased()) return reply(message, 'Text channel required', 'Select an accessible text channel for tracking notifications.', 0xef4444);
      }
      getState().trackers.push({
        id: randomUUID(), guildId: message.guild.id, requesterId: message.author.id, playerName,
        forever, remaining: forever ? null : count, destination, channelId: deliveryChannel?.id || null,
        status: 'WATCHING / OFFLINE', createdAt: new Date().toISOString(),
      });
      await persist();
      return reply(message, 'Tracking Activated', 'Monitoring **' + playerName + '**.\n**Duration:** ' + (forever ? 'Unlimited' : count + ' join notification(s)') + '\n**Delivery:** ' + destination.toUpperCase() + (deliveryChannel ? ' → <#' + deliveryChannel.id + '>' : ''), 0x23a55a);
    }
    if (cmd.name === 'tracklist') return reply(message, 'Active Player Trackers', (getState().trackers.filter(item => item.guildId === message.guild.id).map(item => '**' + item.playerName + '** · ' + (item.forever ? 'Unlimited' : item.remaining + ' notification(s) remaining') + ' · ' + String(item.destination || 'both').toUpperCase() + (item.channelId ? ' → <#' + item.channelId + '>' : '') + ' · ' + (item.status || 'WATCHING / OFFLINE')).join('\n') || 'No active trackers.'), 0x8b93ff);
    if (cmd.name === 'newgamedetect') { const enabled = ['on', 'enable', 'enabled', 'true', 'تشغيل'].includes(String(cmd.args[0]).toLowerCase()); config.newGameDetect = { ...(config.newGameDetect || {}), enabled }; await persist(); return reply(message, 'New-game detection', enabled ? 'Enabled.' : 'Disabled.', enabled ? 0x23a55a : 0xef4444); }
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
  client.on('interactionCreate', async interaction => {
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('sk-help:')) {
      const ownerId = interaction.customId.slice('sk-help:'.length);
      if (interaction.user.id !== ownerId) {
        await interaction.reply({ content: 'This command menu belongs to another user.', ephemeral: true }).catch(() => {});
        return;
      }
      await interaction.update(helpPayload(interaction.values[0], guildConfig(interaction.guildId), ownerId)).catch(async () => {
        if (!interaction.replied && !interaction.deferred) await interaction.reply({ content: 'This menu has expired. Run /help again.', ephemeral: true }).catch(() => {});
      });
      return;
    }
    if (!interaction.isChatInputCommand() || !interaction.guild || interaction.user.bot) return;
    try {
      const actorMember = await interaction.guild.members.fetch(interaction.user.id);
      const message = await interactionAsMessage(interaction, actorMember);
      await executeCommand(message);
    } catch (error) {
      console.error('[SK Command] Slash handler failed:', error);
      const payload = { embeds: [embed('Command failed', friendlyDiscordError(error), 0xef4444)], ephemeral: true };
      if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
      else await interaction.reply(payload).catch(() => {});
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
  return { client, async login(token) { await client.login(token); }, destroy() { if (trackerTimer) clearInterval(trackerTimer); trackerTimer = undefined; return client.destroy(); } };
}
