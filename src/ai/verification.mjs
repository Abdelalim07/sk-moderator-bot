import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createFleetClient } from './fleet.mjs';

function isMissing(error, code) { return String(error?.code ?? error?.rawError?.code ?? '') === code; }
function fail(message) { throw Object.assign(new Error(message), { code: 'ERR_POST_ACTION_VERIFICATION_FAILED' }); }
function arg(args, snake, camel) { return args?.[snake] ?? args?.[camel]; }
function norm(value) { return String(value || '').normalize('NFKC').trim().toLocaleLowerCase('en-US'); }

export async function verifyExecutedAction({ guild, item, result, db, publicChatChannelId, fleetClientFactory = createFleetClient } = {}) {
  const action = String(item?.action || item?.intent || '');
  const args = item?.args || {};
  const data = result?.result && typeof result.result === 'object' ? result.result : result || {};
  if (!guild?.id) fail('Discord guild context is missing; action verification was not performed.');
  if(action==='execute_plan'){
    if(typeof db?.getActionRun!=='function')fail('Durable plan state is unavailable.');
    const run=db.getActionRun(String(item?.id||''));
    if(!run||run.guildId!==String(guild.id)||run.requesterId!==String(item?.requesterId||item?.actorId||''))fail('Plan record does not match the original guild and requester.');
    if(run.steps.some(step=>step.status==='outcome_unknown'||step.status==='executing'))fail('A plan step has an uncertain outcome. Reconcile live state before retrying.');
    if(run.steps.some(step=>step.status==='succeeded'&&step.result?.verified!==true))fail('A plan step is marked successful without stored verification.');
    if(run.steps.some(step=>!['succeeded','failed','prepared'].includes(step.status)))fail('Unsupported plan step state.');
    return {verified:true,partial:run.steps.some(step=>step.status==='failed'||step.status==='prepared'),method:'sqlite-action-run-and-per-step-verification',steps:run.steps.map(step=>({index:step.index,status:step.status}))};
  }

  if (action === 'set_public_chat_access') {
    const channelId = String(arg(args, 'channel_id', 'channelId') || publicChatChannelId || '');
    if (db.getAIChannelAccess(guild.id, channelId, false) !== Boolean(args.enabled)) fail('Public chat setting did not match after SQLite re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'set_owner_auto_confirm') {
    if (db.getOwnerAutoConfirm(guild.id) !== Boolean(args.enabled)) fail('Owner auto-confirm did not match after SQLite re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'send_role_dm_campaign') {
    const campaignKey = String(data.campaignKey || args.campaignKey || '');
    if (!/^[a-f0-9]{64}$/iu.test(campaignKey)) fail('Campaign did not return its persistent idempotency key.');
    const stored = db.getDMCampaign(campaignKey);
    if (!stored || stored.status === 'in_progress') fail('Campaign outcome was not finalized in SQLite.');
    for (const [field, actual] of [['sent', 'sent_count'], ['skipped', 'skipped_count'], ['failed', 'failed_count']]) {
      if (Number(data[field] || 0) !== Number(stored[actual] || 0)) fail('Persisted campaign ' + field + ' count did not match the execution result.');
    }
    if (String(data.status || '') !== String(stored.status || '')) fail('Persisted campaign status did not match the execution result.');
    return { verified: true, method: 'sqlite-campaign-refetch' };
  }
  if (action === 'delete_messages') {
    if (String(data.channelId || '') !== String(args.channelId || '') || !Number.isInteger(data.deleted) || data.deleted < 0 || data.deleted > Number(args.count || 0) || !Number.isInteger(data.scanned) || data.scanned < data.deleted) fail('Message deletion result did not match the confirmed channel and count.');
    return { verified: true, method: 'discord-delete-api-result' };
  }
  if (action === 'moderate_member') {
    const userId = String(data.memberId || arg(args, 'member_id', 'memberId') || '');
    const operation = String(args.operation || '');
    if (!/^\d{17,22}$/u.test(userId)) fail('Discord did not return a verifiable target ID.');
    if (operation === 'ban') {
      const ban = await guild.bans.fetch(userId).catch(error => { if (isMissing(error, '10026')) return null; throw error; });
      if (String(ban?.user?.id || '') !== userId) fail('Discord ban not found after re-fetch.');
      return { verified: true, method: 'discord-ban-refetch' };
    }
    if (operation === 'unban') {
      const ban = await guild.bans.fetch(userId).catch(error => { if (isMissing(error, '10026')) return null; throw error; });
      if (ban) fail('Discord still reports the user as banned after unban.');
      return { verified: true, method: 'discord-ban-refetch' };
    }
    if (operation === 'kick') {
      const member = await guild.members.fetch({ user: userId, force: true }).catch(error => { if (isMissing(error, '10007')) return null; throw error; });
      if (member) fail('Member is still present after kick.');
      return { verified: true, method: 'discord-member-refetch' };
    }
    const member = await guild.members.fetch({ user: userId, force: true });
    const until = member.communicationDisabledUntilTimestamp || null;
    if (operation === 'timeout' && !(Number(until) > Date.now())) fail('Member has no active timeout after timeout.');
    if (operation === 'remove_timeout' && until) fail('Member still has an active timeout after removal.');
    if (operation === 'nickname' && member.nickname !== (args.nickname ?? null)) fail('Nickname did not match after re-fetch.');
    if (operation === 'reset_nickname' && member.nickname) fail('Nickname was not reset after re-fetch.');
    if (!['timeout', 'remove_timeout', 'nickname', 'reset_nickname'].includes(operation)) fail('No verifier exists for this moderation operation.');
    return { verified: true, method: 'discord-member-refetch' };
  }
  if (action === 'manage_member_role') {
    const memberId = String(data.memberId || arg(args, 'member_id', 'memberId') || '');
    const roleId = String(data.roleId || arg(args, 'role_id', 'roleId') || '');
    const member = await guild.members.fetch({ user: memberId, force: true });
    await guild.roles.fetch(roleId, { force: true });
    const present = member.roles.cache.has(roleId);
    if (args.operation === 'add' && !present) fail('Role was not present after assignment.');
    if (args.operation === 'remove' && present) fail('Role remained after removal.');
    return { verified: true, method: 'discord-member-and-role-refetch' };
  }
  if (action === 'create_role') {
    const role = await guild.roles.fetch(String(data.roleId || data.id || ''), { force: true });
    if (!role) fail('Created role was not found after re-fetch.');
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'delete_role') {
    const roleId = String(data.roleId || arg(args, 'role_id', 'roleId') || '');
    const role = await guild.roles.fetch(roleId, { force: true }).catch(error => { if (isMissing(error, '10011')) return null; throw error; });
    if (role) fail('Deleted role still exists after re-fetch.');
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'edit_role') {
    const role = await guild.roles.fetch(String(data.roleId || arg(args, 'role_id', 'roleId') || ''), { force: true });
    const op = String(args.operation || '');
    if (op === 'rename' && role.name !== (args.newName || args.new_name)) fail('Role name did not match after re-fetch.');
    if (op === 'set_color' && Number(role.color) !== Number(args.color)) fail('Role color did not match after re-fetch.');
    if (op === 'set_position' && Number(role.position) !== Number(args.position)) fail('Role position did not match after re-fetch.');
    if (op === 'set_permissions') {
      const bits = (args.permissions || []).map(name => PermissionFlagsBits[name]);
      if (bits.some(bit => bit === undefined) || role.permissions.bitfield !== new PermissionsBitField(bits).bitfield) fail('Role permissions did not match after re-fetch.');
    }
    return { verified: true, method: 'discord-role-refetch' };
  }
  if (action === 'create_channel' || action === 'create_text_channel') {
    const channelId = String(data.channelId || data.id || '');
    if (!channelId || !(await guild.channels.fetch(channelId, { force: true }))) fail('Created channel was not found after re-fetch.');
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'delete_channel' || action === 'delete_text_channel') {
    const channelId = String(data.channelId || arg(args, 'channel_id', 'channelId') || '');
    const channel = await guild.channels.fetch(channelId, { force: true }).catch(error => { if (isMissing(error, '10003')) return null; throw error; });
    if (channel) fail('Deleted channel still exists after re-fetch.');
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'manage_channel') {
    const channel = await guild.channels.fetch(String(data.channelId || arg(args, 'channel_id', 'channelId') || ''), { force: true });
    const op = String(args.operation || '');
    if (op === 'rename' && channel.name !== (args.newName || args.new_name)) fail('Channel name did not match after re-fetch.');
    if (op === 'set_topic' && channel.topic !== (args.topic || '')) fail('Channel topic did not match after re-fetch.');
    if (op === 'set_slowmode' && Number(channel.rateLimitPerUser) !== Number(args.slowmodeSeconds ?? args.slowmode_seconds)) fail('Channel slowmode did not match after re-fetch.');
    if (op === 'move' && String(channel.parentId || '') !== String(args.parentCategoryId || args.parent_category_id || '')) fail('Channel parent did not match after re-fetch.');
    if (op === 'lock' || op === 'unlock') {
      const bit = channel.isVoiceBased?.() ? PermissionFlagsBits.Connect : PermissionFlagsBits.SendMessages;
      const overwrite = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
      const denied = Boolean(overwrite?.deny?.has(bit));
      if (op === 'lock' && !denied) fail('Channel was not locked after re-fetch.');
      if (op === 'unlock' && denied) fail('Channel remained locked after re-fetch.');
    }
    return { verified: true, method: 'discord-channel-refetch' };
  }
  if (action === 'set_channel_access') {
    const channel = await guild.channels.fetch(String(data.channelId || arg(args, 'channel_id', 'channelId') || ''), { force: true });
    const targetId = String(data.targetId || arg(args, 'target_id', 'targetId') || '');
    const bit = PermissionFlagsBits[String(args.permissionName || args.permission_name || '')];
    const overwrite = channel.permissionOverwrites.cache.get(targetId);
    if (bit === undefined || !overwrite) fail('Permission overwrite was not found or is unsupported.');
    if (args.allowed ? !overwrite.allow.has(bit) : !overwrite.deny.has(bit)) fail('Permission overwrite did not match after re-fetch.');
    return { verified: true, method: 'discord-overwrite-refetch' };
  }
  if (action === 'send_channel_message') {
    const channel = await guild.channels.fetch(String(data.channelId || ''), { force: true });
    const message = await channel.messages.fetch(String(data.messageId || ''));
    if (!message?.id) fail('Sent channel message could not be found after re-fetch.');
    return { verified: true, method: 'discord-message-refetch' };
  }
  if (action === 'send_direct_message') {
    const channelId = String(data.channelId || ''), messageId = String(data.messageId || '');
    if (!channelId || !messageId) fail('DM receipt did not contain a verifiable ID.');
    const channel = await guild.client.channels.fetch(channelId);
    if (!await channel.messages.fetch(messageId)) fail('Sent DM could not be found after re-fetch.');
    return { verified: true, method: 'discord-dm-refetch' };
  }
  if (['fleet_host_duel', 'fleet_room_action', 'fleet_stop_room'].includes(action)) {
    const roomId = String(data.roomId || arg(args, 'room_id', 'roomId') || '');
    const actorId = String(item.actorId || item.requesterId || '');
    if (!roomId || !/^\d{17,22}$/u.test(actorId)) fail('Fleet verification context is incomplete.');
    const client = fleetClientFactory(), identity = { guildId: guild.id, discordUserId: actorId };
    if (action === 'fleet_stop_room') {
      const listing = await client.listRooms(identity);
      if ((listing.rooms || []).some(room => String(room.id || room.roomId || '') === roomId)) fail('Fleet still lists the room after stop.');
      return { verified: true, method: 'fleet-list-refetch' };
    }
    const response = await client.getRoom(roomId, identity), room = response?.room || response;
    if (!room || String(room.id || room.roomId || '') !== roomId) fail('Fleet room not found after re-fetch.');
    if (action === 'fleet_room_action' && ['kick', 'ban'].includes(String(args.fleetAction || args.fleet_action || ''))) {
      const player = norm(args.playerName || args.player_name);
      if (!player || !Array.isArray(room.players) || room.players.some(p => norm(p.name || p.username) === player)) fail('Fleet room roster does not confirm the player removal.');
    }
    return { verified: true, method: 'fleet-room-refetch' };
  }
  if (action === 'remember_server_fact') {
    if (!db.listGuildMemory(guild.id, String(args.key || '')).some(row => row.key === args.key)) fail('Saved server fact was not found after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  if (action === 'forget_server_fact') {
    if (db.listGuildMemory(guild.id, String(args.key || '')).some(row => row.key === args.key)) fail('Deleted server fact remains after re-fetch.');
    return { verified: true, method: 'sqlite-read-after-write' };
  }
  fail('This write has no post-action verifier; do not report it as successful.');
}


export async function reconcileUnknownActionRuns({
  guild,
  db,
  publicChatChannelId,
  fleetClientFactory = createFleetClient,
  limit = 10
} = {}) {
  if (!guild?.id || typeof db?.listActionRuns !== 'function' || typeof db?.updateActionStep !== 'function') {
    return { checked: 0, reconciled: 0, unresolved: 0 };
  }
  const runs = db.listActionRuns({ guildId: String(guild.id), status: 'outcome_unknown', limit: Math.min(20, Math.max(1, Number(limit) || 10)) });
  let checked = 0;
  let reconciled = 0;
  let unresolved = 0;
  for (const run of runs) {
    for (const step of run.steps || []) {
      if (step.status !== 'outcome_unknown') continue;
      checked += 1;
      const item = {
        id: run.id,
        runId: run.id,
        stepIndex: step.index,
        action: step.action,
        args: step.args,
        actorId: run.requesterId,
        requesterId: run.requesterId
      };
      try {
        // Reconciliation is deliberately read-only. A failed or inconclusive verifier
        // leaves the record outcome_unknown; it never retries the original Discord/Fleet write.
        const proof = await verifyExecutedAction({
          guild,
          item,
          result: step.result || {},
          db,
          publicChatChannelId,
          fleetClientFactory
        });
        if (proof?.verified !== true) {
          unresolved += 1;
          continue;
        }
        db.updateActionStep(run.id, step.index, 'succeeded', {
          result: {
            verified: true,
            reconciled: true,
            method: String(proof.method || 'live-read-after-restart').slice(0, 100),
            reconciledAt: new Date().toISOString()
          },
          reconcile: true
        });
        reconciled += 1;
      } catch {
        unresolved += 1;
      }
    }
  }
  return { checked, reconciled, unresolved };
}
