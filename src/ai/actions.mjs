import { createHash, randomUUID } from 'node:crypto';

const pending = new Map();
const ACTION_ALLOWLIST = new Set([
  'create_text_channel', 'create_channel', 'delete_text_channel', 'delete_messages', 'delete_channel', 'manage_channel', 'set_channel_access', 'send_channel_message', 'send_direct_message', 'send_role_dm_campaign', 'manage_member_role',
  'create_role', 'edit_role', 'delete_role', 'moderate_member', 'remember_server_fact', 'forget_server_fact',
  'fleet_room_action', 'fleet_stop_room', 'fleet_host_duel', 'create_code_change_pr', 'create_self_repair_pr', 'rollback_code_change_pr', 'set_public_chat_access', 'execute_plan'
]);

function formatDuration(seconds) {
  let remaining = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
  const units = [[86_400, 'day'], [3_600, 'hour'], [60, 'minute'], [1, 'second']];
  const parts = [];
  for (const [size, label] of units) {
    const amount = Math.floor(remaining / size);
    if (amount > 0) {
      parts.push(amount + ' ' + label + (amount === 1 ? '' : 's'));
      remaining %= size;
    }
  }
  return parts.join(' ') || '0 seconds';
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function createPendingAction({ guildId, requesterId, action, args, now = Date.now() }) {
  if (!ACTION_ALLOWLIST.has(action)) throw new Error('This action is not allowlisted.');
  if (pending.size >= 200) {
    for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id);
    if (pending.size >= 200) throw new Error('Too many pending confirmations. Try again shortly.');
  }
  const id = randomUUID();
  const payload = structuredClone(args);
  const item = {
    id,
    guildId: String(guildId),
    requesterId: String(requesterId),
    action,
    args: payload,
    argsHash: digest(payload),
    createdAt: now,
    expiresAt: now + 120_000
  };
  pending.set(id, item);
  return { id, action, expiresAt: item.expiresAt, description: describeAction(action, payload) };
}

function describeAction(action, args) {
  if (action === 'create_text_channel') return 'Create text channel #' + args.name + (args.topic ? ' — topic: ' + args.topic.slice(0, 160) : '');
  if (action === 'create_channel') return 'Create ' + args.channelType + ' channel ' + args.name + (args.categoryName ? ' under ' + args.categoryName : '');
  if (action === 'delete_channel') return 'Delete Discord channel/category ' + args.channelName;
  if (action === 'manage_channel') return 'Update channel #' + args.channelName + ': ' + args.operation;
  if (action === 'set_channel_access') return 'Set ' + args.permission + ' access for ' + args.targetLabel + ' in #' + args.channelName + ' to ' + (args.allowed ? 'allowed' : 'denied');
  if (action === 'edit_role') return 'Update role ' + args.roleName + ': ' + args.operation;
  if (action === 'send_channel_message') return 'Send to #' + (args.channelName || args.channelId) + ': ' + args.content.slice(0, 180);
  if (action === 'send_direct_message') return 'Send one direct message to ' + (args.memberLabel || args.memberId) + ': ' + args.content.slice(0, 180);
  if (action === 'send_role_dm_campaign') return 'Send one DM to members of @' + (Array.isArray(args.roleNames) ? args.roleNames.join(' OR @') : 'selected roles') + ' (' + (args.activeOnly ? 'active only' : 'all role holders') + ')';
  if (action === 'manage_member_role') return (args.operation === 'add' ? 'Assign role ' : 'Remove role ') + (args.roleName || args.roleId) + ' for member ' + (args.memberLabel || args.memberId);
  if (action === 'create_role') return 'Create Discord role ' + args.name;
  if (action === 'delete_role') return 'Delete Discord role ' + (args.roleName || args.roleId);
  if (action === 'delete_messages') return 'Delete up to ' + args.count + ' ' + args.filter + ' message(s) from #' + args.channelName;
  if (action === 'delete_text_channel') return 'Delete channel #' + (args.channelName || args.channelId);
  if (action === 'moderate_member') {
    const operation = String(args.operation || 'moderate');
    const target = args.memberLabel || args.memberId;
    return operation + ' member ' + target + (operation === 'timeout' ? ' for ' + formatDuration(args.durationSeconds) : '') + (args.dmMessage ? ' and send a custom DM notice' : '');
  }
  if (action === 'fleet_host_duel') return 'Host private SK Duel room in ' + (args.regionName || args.preset) + (args.channelName ? ' named ' + args.channelName : '');
  if (action === 'fleet_room_action') return 'Fleet room ' + (args.roomName || args.roomId) + ': ' + args.fleetAction;
  if (action === 'fleet_stop_room') return 'Stop Fleet room ' + (args.roomName || args.roomId);
  if (action === 'remember_server_fact') return 'Save server memory [' + args.key + ']: ' + args.content.slice(0, 180);
  if (action === 'forget_server_fact') return 'Delete server memory [' + args.key + ']';
  if (action === 'create_code_change_pr') return 'Create owner-review code PR: ' + args.title + ' (' + (Array.isArray(args.changes) ? args.changes.length : 0) + ' approved files)';
  if (action === 'create_self_repair_pr') return 'Prepare an owner-review Self-repair PR: ' + String(args.request || '').slice(0, 150);
  if (action === 'execute_plan') return 'Execute verified plan ('+(Array.isArray(args.steps)?args.steps.length:0)+' channel/role changes): '+(args.steps||[]).map((step,index)=>(index+1)+'. '+step.intent).join('; ');
  if (action === 'rollback_code_change_pr') return 'Create rollback PR for merged code PR #' + args.pullNumber + '; no merge will occur automatically';
  if (action === 'set_public_chat_access') return (args.enabled ? 'Enable' : 'Disable') + ' public AI chat in #' + (args.channelName || 'ai-chat');
  return 'Execute an administrative action';
}

export async function confirmPendingAction({ id, guildId, requesterId, authorize, execute, now = Date.now() }) {
  const item = pending.get(String(id));
  if (!item) return { ok: false, reason: 'This confirmation is missing, expired, or already used.' };
  if (item.expiresAt <= now) {
    pending.delete(item.id);
    return { ok: false, action: item.action, reason: 'This confirmation expired. Ask the assistant to prepare it again.' };
  }
  if (item.guildId !== String(guildId) || item.requesterId !== String(requesterId)) {
    return { ok: false, action: item.action, reason: 'Only the original requester can confirm this action in its original server.' };
  }
  if (digest(item.args) !== item.argsHash || !ACTION_ALLOWLIST.has(item.action)) {
    pending.delete(item.id);
    return { ok: false, action: item.action, reason: 'Confirmation integrity check failed.' };
  }
  const allowed = await authorize(item);
  if (!allowed.ok) {
    pending.delete(item.id);
    return { ok: false, action: item.action, reason: allowed.reason || 'Authorization failed.' };
  }
  pending.delete(item.id);
  try {
    const result = await execute(item, allowed.context);
    return { ok: true, action: item.action, result };
  } catch (error) {
    return { ok: false, action: item.action, reason: String(error.message || 'Action execution failed.').slice(0, 300) };
  }
}

export function cancelPendingAction({ id, guildId, requesterId }) {
  const item = pending.get(String(id));
  if (!item) return false;
  if (item.guildId !== String(guildId) || item.requesterId !== String(requesterId)) return false;
  pending.delete(item.id);
  return true;
}

export function pendingActionCount() {
  return pending.size;
}
