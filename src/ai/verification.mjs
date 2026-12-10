function codeOf(error) {
  const value = error?.code ?? error?.rawError?.code ?? null;
  return value === null || value === undefined ? null : String(value);
}
function missing(error, code) { return codeOf(error) === code; }
function fail(reason, code = 'ERR_POST_ACTION_VERIFICATION_FAILED') {
  throw Object.assign(new Error(reason), { code });
}
function arg(args, snake, camel) { return args?.[snake] ?? args?.[camel]; }
function normalizeName(value) { return String(value || '').normalize('NFKC').trim().toLocaleLowerCase('en-US'); }

export async function verifyExecutedAction({ guild, item, result, db, publicChatChannelId, fleetClientFactory } = {}) {
  const action = String(item?.action || item?.intent || '');
  const args = item?.args || {};
  const data = result?.result && typeof result.result === 'object' ? result.result : result || {};
  if (!guild?.id) fail('Discord guild context is unavailable; execution result was not verified.');
  if (action === 'set_public_chat_access') {
    const channelId = String(arg(args, 'channel_id', 'channelId') || publicChatChannelId || '');
    const actual = db.getAIChannelAccess(guild.id, channelId, false);
    if (actual !== Boolean(args.enabled)) fail('Public chat setting did not match the requested value after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'set_owner_auto_confirm') {
    if (db.getOwnerAutoConfirm(guild.id) !== Boolean(args.enabled)) fail('Owner auto-confirm setting did not match after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'moderate_member') {
    const userId = String(data.memberId || arg(args, 'member_id', 'memberId') || '');
    const operation = String(args.operation || '');
    if (!/^\d{17,22}$/u.test(userId)) fail('Discord did not return a verifiable target user ID.');
    if (operation === 'ban') {
      const ban = await guild.bans.fetch(userId).catch(error => { if (missing(error, '10026')) return null; throw error; });
      if (!ban?.user?.id || String(ban.user.id) !== userId) fail('Discord ban could not be found after re-fetch.');
      return { verified: true, method: 'discord-ban-refetch' };
    }
    if (operation === 'unban') {
      const ban = await guild.bans.fetch(userId).catch(error => { if (missing(error, '10026')) return null; throw error; });
      if (ban) fail('Discord still reports this user as banned after unban.');
      return { verified: true, method: 'discord-ban-refetch' };
    }
    if (operation === 'kick') {
      const member = await guild.members.fetch({ user: userId, force: true }).catch(error => { if (missing(error, '10007')) return null; throw error; });
      if (member) fail('Member is still present after the kick operation.');
      return { verified: true, method: 'discord-member-refetch' };
    }
    const member = await guild.members.fetch({ user: userId, force: true });
    const until = member.communicationDisabledUntilTimestamp || null;
    if (operation === 'timeout' && !(Number(until) > Date.now())) fail('Member has no active timeout after the timeout operation.');
    if (operation === 'remove_timeout' && until) fail('Member still has an active timeout after timeout removal.');
    if (operation === 'nickname' && member.nickname !== (args.nickname ?? null)) fail('Nickname did not match after re-fetch.');
    if (operation === 'reset_nickname' && member.nickname) fail('Nickname was not reset after re-fetch.');
    if (!['timeout', 'remove_timeout', 'nickname', 'reset_nickname'].includes(operation)) fail('No verifier exists for this moderation operation.');
    return { verified: true, method: 'discord-member-refetch' };
  }
  if (action === 'manage_member_role') {
    const userId = String(data.memberId || arg(args, 'member_id', 'memberId') || '');
    const roleId = String(data.roleId || arg(args, 'role_id', 'roleId') || '');
    const member = await guild.members.fetch({ user: userId, force: true });
    await guild.roles.fetch(roleId, { force: true });
    const hasRole = member.roles.cache.has(roleId);
    if (args.operation === 'add' && !hasRole) fail('Role was not present on the member after assignment.');
    if (args.operation === 'remove' && hasRole) fail('Role remained on the member after removal.');
    return { verified: true, method: 'discord-member-and-role-refetch' };
  }
  if (action === 'create_role') {
    const role = await guild.roles.fetch(String(data.roleId || data.id || ''), { force: true });
    if (!role) fail('Created role was not found after re-fetch.');
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'delete_role') {
    const id = String(data.roleId || arg(args, 'role_id', 'roleId') || '');
    const role = await guild.roles.fetch(id, { force: true }).catch(error => { if (missing(error, '10011')) return null; throw error; });
    if (role) fail('Deleted role still exists after re-fetch.');
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'edit_role') {
    const id = String(data.roleId || arg(args, 'role_id', 'roleId') || '');
    const role = await guild.roles.fetch(id, { force: true });
    const operation = String(args.operation || '');
    if (operation === 'rename' && role.name !== (args.newName || args.new_name)) fail('Role name did not match after re-fetch.');
    if (operation === 'set_color' && Number(role.color) !== Number(args.color)) fail('Role color did not match after re-fetch.');
    if (operation === 'set_position' && Number(role.position) !== Number(args.position)) fail('Role position did not match after re-fetch.');
    if (operation === 'set_permissions') {
      const expected = (args.permissions || []).reduce((bits, name) => bits | (1n << BigInt(requirePermissionBit(name))), 0n);
      if (BigInt(role.permissions.bitfield) !== expected) fail('Role permissions did not match after re-fetch.');
    }
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'create_channel' || action === 'create_text_channel') {
    const id = String(data.channelId || data.id || '');
    if (!id) fail('Discord did not return the created channel ID.');
    const channel = await guild.channels.fetch(id, { force: true });
    if (!channel) fail('Created channel was not found after re-fetch.');
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'delete_channel' || action === 'delete_text_channel') {
    const id = String(data.channelId || arg(args, 'channel_id', 'channelId') || '');
    const channel = await guild.channels.fetch(id, { force: true }).catch(error => { if (missing(error, '10003')) return null; throw error; });
    if (channel) fail('Deleted channel still exists after re-fetch.');
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'manage_channel') {
    const id = String(data.channelId || arg(args, 'channel_id', 'channelId') || '');
    const channel = await guild.channels.fetch(id, { force: true });
    const operation = String(args.operation || '');
    if (operation === 'rename' && channel.name !== (args.newName || args.new_name)) fail('Channel name did not match after re-fetch.');
    if (operation === 'set_topic' && channel.topic !== (args.topic || '')) fail('Channel topic did not match after re-fetch.');
    if (operation === 'set_slowmode' && Number(channel.rateLimitPerUser) !== Number(args.slowmodeSeconds ?? args.slowmode_seconds)) fail('Slowmode did not match after re-fetch.');
    if (!['rename', 'set_topic', 'move', 'set_slowmode', 'lock', 'unlock'].includes(operation)) fail('No verifier exists for this channel operation.');
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'set_channel_access') {
    const channel = await guild.channels.fetch(String(data.channelId || arg(args, 'channel_id', 'channelId')), { force: true });
    const targetId = String(data.targetId || arg(args, 'target_id', 'targetId') || '');
    const permissionName = String(args.permissionName || args.permission_name || '');
    const allowed = Boolean(args.allowed);
    const overwrite = channel.permissionOverwrites.cache.get(targetId);
    if (!overwrite) fail('Channel permission overwrite was not found after re-fetch.');
    const bit = permissionName === 'ViewChannel' ? 1n << 10n : permissionName === 'SendMessages' ? 1n << 11n : permissionName === 'Connect' ? 1n << 20n : null;
    if (!bit) fail('Permission verifier does not support this permission.');
    const actual = allowed ? (overwrite.allow.bitfield & bit) !== 0n : (overwrite.deny.bitfield & bit) !== 0n;
    if (!actual) fail('Channel permission overwrite did not match the requested value.');
    return { verified: true, method: 'discord-overwrite-refetch' };
  }
  if (action === 'send_channel_message') {
    const channel = await guild.channels.fetch(String(data.channelId || ''), { force: true });
    const message = await channel.messages.fetch(String(data.messageId || ''));
    if (!message?.id) fail('Sent message could not be found after re-fetch.');
    return { verified: true, method: 'discord-message-refetch' };
  }
  if (action === 'send_direct_message') {
    const channelId = String(data.channelId || '');
    const messageId = String(data.messageId || '');
    if (!channelId || !messageId) fail('DM receipt did not include a verifiable channel and message ID.');
    const channel = await guild.client.channels.fetch(channelId);
    const message = await channel.messages.fetch(messageId);
    if (!message?.id) fail('Sent DM could not be found after re-fetch.');
    return { verified: true, method: 'discord-dm-refetch' };
  }
  if (action === 'fleet_host_duel' || action === 'fleet_room_action' || action === 'fleet_stop_room') {
    const client = fleetClientFactory();
    const roomId = String(data.roomId || arg(args, 'room_id', 'roomId') || '');
    const actorId = String(item.actorId || item.requesterId || '');
    if (!roomId || !/^\d{17,22}$/u.test(actorId)) fail('Fleet post-action verification context is incomplete.');
    const response = await client.getRoom(roomId, { guildId: guild.id, discordUserId: actorId });
    const room = response?.room || response;
    if (!room || String(room.id || room.roomId || '') !== roomId) fail('Fleet room could not be found after re-fetch.');
    if (action === 'fleet_stop_room' && !['stopped', 'closed', 'offline', 'ended'].includes(String(room.status || '').toLowerCase())) fail('Fleet still reports the room as active after stop.');
    const fleetAction = String(arg(args, 'fleet_action', 'fleetAction') || '');
    if (action === 'fleet_room_action' && ['kick', 'ban'].includes(fleetAction)) {
      const target = normalizeName(arg(args, 'player_name', 'playerName'));
      if (target && Array.isArray(room.players) && room.players.some(player => normalizeName(player.name) === target)) fail('Fleet still lists the targeted player after the action.');
    }
    if (action === 'fleet_room_action' && fleetAction === 'set_public' && Boolean(room.public) !== Boolean(args.public)) fail('Fleet room visibility did not match after re-fetch.');
    if (action === 'fleet_room_action' && !['kick', 'ban', 'set_public'].includes(fleetAction)) fail('This Fleet action has no state verifier yet.');
    return { verified: true, method: 'fleet-room-refetch' };
  }
  if (action === 'remember_server_fact') {
    const rows = db.listGuildMemory(guild.id, String(args.key || ''));
    if (!rows.some(row => String(row.key || row.memory_key) === String(args.key))) fail('Saved server fact was not found after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'forget_server_fact') {
    const rows = db.listGuildMemory(guild.id, String(args.key || ''));
    if (rows.some(row => String(row.key || row.memory_key) === String(args.key))) fail('Deleted server fact remains after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  fail('Action executed but has no safe post-action verifier. Do not retry until the current state is checked.');
}

function normalizeName(value) { return String(value || '').normalize('NFKC').trim().toLocaleLowerCase('en-US'); }
function requirePermissionBit(name) {
  const bits = { Administrator: 3, ManageChannels: 4, ManageGuild: 5, AddReactions: 6, ViewAuditLog: 7, ViewChannel: 10, SendMessages: 11, ManageMessages: 13, EmbedLinks: 14, AttachFiles: 15, ReadMessageHistory: 16, MentionEveryone: 17, ManageRoles: 28, ManageWebhooks: 29, ManageEmojisAndStickers: 30, Connect: 20, Speak: 21, MuteMembers: 22, DeafenMembers: 23, MoveMembers: 24, ManageNicknames: 27 };
  if (!Object.hasOwn(bits, name)) fail('Unknown permission name: ' + name);
  return bits[name];
}
