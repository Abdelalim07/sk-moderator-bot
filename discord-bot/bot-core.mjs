import { Client, GatewayIntentBits, Partials, EmbedBuilder, PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getState, guildConfig, persist, addLog, dataRoot } from './storage.mjs';
import { startTracker } from './tracker.mjs';

const aliases = {
  help: ['help', 'مساعدة'], ban: ['ban', 'حظر', 'باند'], unban: ['unban'], kick: ['kick', 'طرد'],
  mute: ['mute', 'timeout', 'اسكات'], unmute: ['unmute'], warn: ['warn', 'تحذير'], warnings: ['warnings', 'تحذيرات'],
  removewarn: ['removewarn', 'unwarn', 'حذف-تحذير', 'ازالة-تحذير'], clear: ['clear', 'مسح'], lock: ['lock', 'قفل'],
  unlock: ['unlock', 'فتح'], slowmode: ['slowmode', 'بطء'], nick: ['nick', 'اسم'], role: ['role', 'رتبة'],
  move: ['move', 'نقل'], track: ['track', 'تتبع'], tracklist: ['tracklist'],
  newgamedetect: ['newgamedetect', 'كشف-لعبة'], prefix: ['prefix', 'بادئة'], alias: ['alias', 'اختصار']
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
  new SlashCommandBuilder().setName('track').setDescription('Track a player').addStringOption(option => option.setName('player').setDescription('Player name').setRequired(true)).addStringOption(option => option.setName('duration').setDescription('forever or join count')),
  new SlashCommandBuilder().setName('tracklist').setDescription('Show active player trackers'),
  new SlashCommandBuilder().setName('newgamedetect').setDescription('Enable or disable new-game alerts').addBooleanOption(option => option.setName('enabled').setDescription('Enable detection').setRequired(true)),
  new SlashCommandBuilder().setName('prefix').setDescription('Change the server command prefix').addStringOption(option => option.setName('value').setDescription('One or more prefix characters').setRequired(true).setMinLength(1).setMaxLength(3)),
  new SlashCommandBuilder().setName('alias').setDescription('Add or remove an alias for a command').addStringOption(option => option.setName('command').setDescription('Command name').setRequired(true)).addStringOption(option => option.setName('alias').setDescription('Alias text').setRequired(true)).addStringOption(option => option.setName('action').setDescription('Add or remove').addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' })),
].map(command => command.toJSON());
const parse = (message, config) => {
  if (!message.content.startsWith(config.prefix)) return null;
  const parts = message.content.slice(config.prefix.length).trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const raw = parts.shift()?.replace(/^"|"$/g, '').toLowerCase();
  const custom = Object.entries(config.aliases || {}).find(([, values]) => Array.isArray(values) && values.map(String).map(value => value.toLowerCase()).includes(raw));
  return { name: custom?.[0] || commandMap.get(raw) || raw, args: parts.map(value => value.replace(/^"|"$/g, '')) };
};
const embed = (title, description, color = 0x09090b) => new EmbedBuilder()
  .setAuthor({ name: 'SK MODERATOR • SHADOW KINGS' })
  .setTitle(title)
  .setDescription(description)
  .setColor([0xef4444, 0xf59e0b].includes(color) ? 0x9f1239 : 0x09090b)
  .setTimestamp()
  .setFooter({ text: 'SK Moderator • Secure moderation system' });
const reply = (message, title, description, color) => message.reply({ embeds: [embed(title, description, color)] }).catch(() => message.channel.send({ embeds: [embed(title, description, color)] }));
const helpReply = (message, config) => message.reply({ embeds: [new EmbedBuilder()
  .setAuthor({ name: 'SK MODERATOR • SHADOW KINGS' })
  .setTitle('SK Moderator Command Center')
  .setDescription(`Prefix: **${config.prefix}**\nUse Slash Commands with **/** or type **${config.prefix}help <command>** for guidance.`)
  .setColor(0x09090b)
  .addFields(
    { name: 'Moderation', value: '`ban` · `unban` · `kick` · `mute` · `unmute`\n`warn` · `warnings` · `removewarn`', inline: false },
    { name: 'Channel & Members', value: '`clear` · `lock` · `unlock` · `slowmode`\n`nick` · `role` · `move`', inline: false },
    { name: 'SK Tools', value: '`track` · `tracklist` · `newgamedetect`', inline: false },
    { name: 'Server Settings', value: '`prefix` · `alias`', inline: false },
  )
  .setTimestamp()
  .setFooter({ text: 'SK Moderator • Secure moderation system' })] }).catch(() => {});
const moderator = (message, config) => message.member?.permissions.has(PermissionsBitField.Flags.ManageGuild) || message.member?.permissions.has(PermissionsBitField.Flags.Administrator) || config.modRoles.some(id => message.member?.roles.cache.has(id));
const allowed = (message, config, name) => {
  const rule = config.commands?.[name] || {};
  const roles = [...(message.member?.roles?.cache?.keys?.() ?? [])];
  return rule.enabled !== false && (!rule.allowedRoles?.length || rule.allowedRoles.some(id => roles.includes(id))) && !rule.ignoredRoles?.some(id => roles.includes(id)) && (!rule.allowedChannels?.length || rule.allowedChannels.includes(message.channel.id)) && !rule.ignoredChannels?.includes(message.channel.id);
};
const target = (message, raw) => message.mentions.members.first() || message.guild.members.cache.get(raw);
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
  if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444);
  try {
    await operation();
    if (config.dmPunishments !== false && config.commands?.[commandName]?.dm !== false) {
      await member.send({ embeds: [embed(`You were ${label}`, `Server: **${message.guild.name}**\nReason: ${reason}`, 0xf59e0b)] }).catch(() => {});
    }
    recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: label, executorId: message.author.id, targetId: member.id, reason }, { kind: 'all', title: `${label} action`, description: `<@${member.id}> was ${label}.\n**Reason:** ${reason}`, color: 0xf59e0b });
    return reply(message, `${label} complete`, `${member.user.tag} was ${label}.\n**Reason:** ${reason}`, 0x23a55a);
  } catch (error) {
    return reply(message, 'Action failed', error.message, 0xef4444);
  }
}

function interactionAsMessage(interaction) {
  const options = interaction.options;
  const user = options.getUser('user');
  const member = options.getMember('user') || (user ? interaction.guild?.members.cache.get(user.id) : null);
  const role = options.getRole('role');
  const channel = options.getChannel('channel');
  const args = [];
  if (interaction.commandName === 'unban') args.push(options.getString('user_id'));
  else if (['ban', 'kick', 'mute'].includes(interaction.commandName)) { args.push(member?.id); if (interaction.commandName === 'mute') args.push(options.getInteger('minutes') || 10); args.push(options.getString('reason') || 'No reason provided'); }
  else if (['unmute', 'warnings'].includes(interaction.commandName)) args.push(member?.id);
  else if (interaction.commandName === 'warn') args.push(member?.id, options.getString('reason') || 'No reason provided');
  else if (interaction.commandName === 'removewarn') args.push(member?.id, options.getInteger('number'));
  else if (interaction.commandName === 'clear') args.push(options.getInteger('amount') || 10);
  else if (interaction.commandName === 'slowmode') args.push(options.getInteger('seconds') || 0);
  else if (interaction.commandName === 'nick') args.push(member?.id, options.getString('nickname') || '');
  else if (interaction.commandName === 'role') args.push(options.getString('action'), member?.id);
  else if (interaction.commandName === 'move') args.push(member?.id);
  else if (interaction.commandName === 'track') args.push(options.getString('player'), options.getString('duration') || 'forever');
  else if (interaction.commandName === 'newgamedetect') args.push(options.getBoolean('enabled') ? 'on' : 'off');
  else if (interaction.commandName === 'prefix') args.push(options.getString('value'));
  else if (interaction.commandName === 'alias') args.push(options.getString('command'), options.getString('alias'), options.getString('action') || 'add');
  if (role) args.push(role.id);
  return {
    guild: interaction.guild,
    member: interaction.member,
    author: interaction.user,
    client: interaction.client,
    channel: interaction.channel,
    content: `${guildConfig(interaction.guild.id).prefix || '!'}${interaction.commandName} ${args.filter(value => value !== undefined && value !== null).join(' ')}`,
    mentions: { members: { first: () => member }, roles: { first: () => role }, channels: { find: predicate => channel && predicate(channel) ? channel : null } },
    delete: async () => {},
    reply: payload => interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload),
  };
}

export function createDiscordBot({ onStatus = () => {} } = {}) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildPresences], partials: [Partials.User, Partials.Message, Partials.Channel] });
  let trackerTimer;
  client.once('ready', async () => {
    client.user.setPresence({ status: 'online', activities: [{ name: 'SK • !help', type: 0 }] });
    for (const guild of client.guilds.cache.values()) {
      guildConfig(guild.id);
      await guild.commands.set(slashCommands).catch(() => {});
    }
    await persist();
    onStatus({ ready: true, username: client.user.tag, guilds: client.guilds.cache.size, status: 'online' });
    trackerTimer = startTracker({ client });
  });
  client.on('messageCreate', async message => {
    if (!message.guild || message.author.bot) return;
    const config = guildConfig(message.guild.id);
    const cmd = parse(message, config);
    if (!cmd || !allowed(message, config, cmd.name)) return;
    if (config.commands?.[cmd.name]?.autoDelete) await message.delete().catch(() => {});
    if (cmd.name === 'help') return helpReply(message, config);
    if (!moderator(message, config) && !['track', 'tracklist'].includes(cmd.name)) return;
    const member = target(message, cmd.args[0]);
    if (cmd.name === 'ban') return punish(message, config, 'ban', 'ban', member, why(cmd.args), () => member.ban({ reason: why(cmd.args) }));
    if (cmd.name === 'kick') return punish(message, config, 'kick', 'kick', member, why(cmd.args), () => member.kick(why(cmd.args)));
    if (cmd.name === 'mute') { const minutes = Math.min(40320, Math.max(1, Number(cmd.args[1]) || 10)); return punish(message, config, 'mute', 'muted', member, why(cmd.args), () => member.timeout(minutes * 60000, why(cmd.args))); }
    if (cmd.name === 'unmute') return punish(message, config, 'unmute', 'unmuted', member, 'Manual unmute', () => member.timeout(null));
    if (cmd.name === 'unban') {
      if (!cmd.args[0]) return reply(message, 'User ID required', `Use **${config.prefix}unban <user-id> [reason]**.`, 0xef4444);
      try {
        await message.guild.members.unban(cmd.args[0], why(cmd.args));
        recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'unban', executorId: message.author.id, targetId: cmd.args[0], reason: why(cmd.args) }, { title: 'Unban action', description: `User **${cmd.args[0]}** can rejoin.`, color: 0x23a55a });
        return reply(message, 'Unban complete', `User **${cmd.args[0]}** can rejoin.`, 0x23a55a);
      } catch (error) { return reply(message, 'Unban failed', error.message, 0xef4444); }
    }
    if (cmd.name === 'warn') {
      if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444);
      const rows = getState().guilds[message.guild.id].warnings ||= {};
      rows[member.id] ||= [];
      rows[member.id].push({ by: message.author.id, reason: why(cmd.args), at: new Date().toISOString() });
      await persist();
      if (config.dmPunishments !== false && config.commands?.warn?.dm !== false) await member.send({ embeds: [embed('You received a warning', `Server: **${message.guild.name}**\nReason: ${why(cmd.args)}`, 0xf59e0b)] }).catch(() => {});
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'warn', executorId: message.author.id, targetId: member.id, reason: why(cmd.args) }, { title: 'Warning issued', description: `<@${member.id}> now has **${rows[member.id].length}** warning(s).\n**Reason:** ${why(cmd.args)}`, color: 0xf59e0b });
      return reply(message, 'Warning issued', `${member.user.tag} now has **${rows[member.id].length}** warning(s).`, 0xf59e0b);
    }
    if (cmd.name === 'warnings' || cmd.name === 'removewarn') {
      if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444);
      const rows = getState().guilds[message.guild.id].warnings?.[member.id] || [];
      if (cmd.name === 'warnings') return reply(message, 'Warning history', rows.length ? rows.map((row, i) => `**${i + 1}.** ${row.reason} — <@${row.by}>`).join('\n') : 'No warnings found.', 0x8b93ff);
      const index = Number(cmd.args[1]);
      if (!Number.isInteger(index) || index < 1 || index > rows.length) return reply(message, 'Warning number required', `Use **${config.prefix}removewarn @user <number>**.`, 0xef4444);
      const removed = rows.splice(index - 1, 1)[0];
      await persist();
      recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'removewarn', executorId: message.author.id, targetId: member.id, reason: removed.reason }, { title: 'Warning removed', description: `Warning **${index}** removed from <@${member.id}>.`, color: 0x23a55a });
      return reply(message, 'Warning removed', `Removed warning **${index}** from ${member.user.tag}.`, 0x23a55a);
    }
    if (cmd.name === 'clear') { const amount = Math.min(100, Math.max(1, Number(cmd.args[0]) || 10)); await message.channel.bulkDelete(amount, true); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'clear', executorId: message.author.id, amount }, { title: 'Messages cleared', description: `Deleted **${amount}** messages in <#${message.channel.id}>.`, color: 0x23a55a }); return reply(message, 'Messages cleared', `Deleted **${amount}** messages.`, 0x23a55a); }
    if (cmd.name === 'lock' || cmd.name === 'unlock') { const locked = cmd.name === 'lock'; await message.channel.permissionOverwrites.edit(message.guild.roles.everyone, { SendMessages: !locked }); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: cmd.name, executorId: message.author.id }, { title: locked ? 'Channel locked' : 'Channel unlocked', description: `#${message.channel.name} is now ${locked ? 'read-only' : 'open'}.`, color: locked ? 0xef4444 : 0x23a55a }); return reply(message, locked ? 'Channel locked' : 'Channel unlocked', `#${message.channel.name} is now ${locked ? 'read-only' : 'open'}.`, locked ? 0xef4444 : 0x23a55a); }
    if (cmd.name === 'slowmode') { const seconds = Math.min(21600, Math.max(0, Number(cmd.args[0]) || 0)); await message.channel.setRateLimitPerUser(seconds); recordAudit(message.client, { type: 'moderation', guildId: message.guild.id, action: 'slowmode', executorId: message.author.id, seconds }, { title: 'Slowmode updated', description: `${seconds} second(s) per user in <#${message.channel.id}>.`, color: 0x8b93ff }); return reply(message, 'Slowmode updated', `${seconds} second(s) per user.`, 0x8b93ff); }
    if (cmd.name === 'nick') { if (!member) return reply(message, 'Target required', 'Mention a valid member.', 0xef4444); await member.setNickname(cmd.args.slice(1).join(' ') || null); return reply(message, 'Nickname updated', `${member.user.tag} has a new nickname.`, 0x23a55a); }
    if (cmd.name === 'role') { const action = ['remove', 'del'].includes(cmd.args[0]?.toLowerCase()) ? 'remove' : 'add'; const role = message.mentions.roles.first(); if (!member || !role) return reply(message, 'Role syntax', `Use **${config.prefix}role add/remove @user @role**.`, 0xef4444); await member.roles[action](role); return reply(message, action === 'add' ? 'Role added' : 'Role removed', `${role.name} ${action === 'add' ? 'added to' : 'removed from'} ${member.user.tag}.`, 0x23a55a); }
    if (cmd.name === 'move') { const voice = message.mentions.channels.find(channel => channel.isVoiceBased()); if (!member || !voice) return reply(message, 'Voice move syntax', `Use **${config.prefix}move @user #voice-channel**.`, 0xef4444); await member.voice.setChannel(voice); return reply(message, 'Member moved', `${member.user.tag} → ${voice.name}.`, 0x23a55a); }
    if (cmd.name === 'track') { const forever = String(cmd.args[1] || 'forever').toLowerCase() === 'forever'; const count = Number(cmd.args[1]); getState().trackers.push({ id: randomUUID(), guildId: message.guild.id, requesterId: message.author.id, playerName: cmd.args[0], forever, remaining: forever ? null : (Number.isFinite(count) && count > 0 ? count : 1), channelId: message.channel.id, status: 'Watching / Offline' }); await persist(); return reply(message, 'Tracker armed', `Watching **${cmd.args[0]}** — ${forever ? 'Forever' : `${cmd.args[1]} join(s)`}.`, 0x23a55a); }
    if (cmd.name === 'tracklist') return reply(message, 'Active trackers', (getState().trackers.filter(item => item.guildId === message.guild.id).map(item => `**${item.playerName}** · ${item.forever ? 'Forever' : `${item.remaining} remaining`} · ${item.status || 'Watching / Offline'}`).join('\n') || 'No active trackers.'), 0x8b93ff);
    if (cmd.name === 'newgamedetect') { const enabled = ['on', 'enable', 'enabled', 'true', 'تشغيل'].includes(String(cmd.args[0]).toLowerCase()); config.newGameDetect = { ...(config.newGameDetect || {}), enabled }; await persist(); return reply(message, 'New-game detection', enabled ? 'Enabled.' : 'Disabled.', enabled ? 0x23a55a : 0xef4444); }
    if (cmd.name === 'prefix') { const value = String(cmd.args[0] || '').trim(); if (!/^[^\s]{1,3}$/u.test(value)) return reply(message, 'Invalid prefix', 'Use one to three non-space characters, for example `!`, `?`, or `sk!`.', 0xef4444); config.prefix = value; await persist(); return reply(message, 'Prefix updated', `The server prefix is now **${value}**.`, 0x23a55a); }
    if (cmd.name === 'alias') {
      const requestedCommand = String(cmd.args[0] || '').toLowerCase();
      const canonical = aliases[requestedCommand] ? requestedCommand : commandMap.get(requestedCommand) || requestedCommand;
      const aliasValue = String(cmd.args[1] || '').trim().toLowerCase();
      const action = String(cmd.args[2] || 'add').toLowerCase() === 'remove' ? 'remove' : 'add';
      if (!aliases[canonical] || !aliasValue || !/^[^\s]{1,32}$/u.test(aliasValue)) return reply(message, 'Alias syntax', `Use **${config.prefix}alias <command> <alias> [add|remove]**.`, 0xef4444);
      config.aliases ||= {};
      const current = new Set(Array.isArray(config.aliases[canonical]) ? config.aliases[canonical].map(value => String(value).toLowerCase()) : []);
      if (action === 'add') current.add(aliasValue); else current.delete(aliasValue);
      config.aliases[canonical] = [...current];
      await persist();
      return reply(message, `Alias ${action === 'add' ? 'added' : 'removed'}`, `**${aliasValue}** now ${action === 'add' ? 'runs' : 'no longer runs'} **${canonical}**.`, action === 'add' ? 0x23a55a : 0xef4444);
    }
  });
  client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand() || !interaction.guild || interaction.user.bot) return;
    const config = guildConfig(interaction.guild.id);
    const message = interactionAsMessage(interaction);
    if (!allowed(message, config, interaction.commandName)) return interaction.reply({ embeds: [embed('Command unavailable', 'This command is disabled or restricted in this channel.', 0xef4444)], ephemeral: true });
    if (!moderator(message, config) && !['track', 'tracklist'].includes(interaction.commandName)) return interaction.reply({ embeds: [embed('Moderator access required', 'You do not have permission to use this command.', 0xef4444)], ephemeral: true });
    client.emit('messageCreate', message);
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
