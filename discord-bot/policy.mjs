const ids = value => Array.isArray(value) ? value.map(String).filter(Boolean) : [];
export function hasTimeoutPermission(member) {
  return Boolean(member?.permissions?.has?.('ModerateMembers'));
}

export function isModerator(member, config = {}) {
  if (!member) return false;
  if (member.permissions?.has?.('ManageGuild') || member.permissions?.has?.('Administrator')) return true;
  const cache = member.roles?.cache;
  const roles = cache?.keys ? [...cache.keys()] : Array.isArray(member.roles) ? member.roles : [];
  return ids(config.modRoles).some(id => roles.includes(id));
}
export function isAdmin(member, config = {}, guildOwnerId) {
  if (!member) return false;
  if (member.id && member.id === guildOwnerId) return true;
  if (member.permissions?.has?.('Administrator')) return true;
  const cache = member.roles?.cache;
  const roles = cache?.keys ? [...cache.keys()].map(String) : Array.isArray(member.roles) ? member.roles.map(String) : [];
  return ids(config.adminRoles).some(id => roles.includes(id));
}
export function isCommandAllowed(message, config = {}, commandName) {
  const rule = config.commands?.[String(commandName || '').toLowerCase()] || {};
  const cache = message.member?.roles?.cache;
  const roles = new Set(cache?.keys ? [...cache.keys()] : Array.isArray(message.member?.roles) ? message.member.roles.map(String) : []);
  const channel = String(message.channel?.id || '');
  const allowedRoles = ids(rule.allowedRoles), ignoredRoles = ids(rule.ignoredRoles);
  const allowedChannels = ids(rule.allowedChannels), ignoredChannels = ids(rule.ignoredChannels);
  if (rule.enabled === false || ignoredRoles.some(id => roles.has(id)) || ignoredChannels.includes(channel)) return false;
  if (allowedRoles.length && !allowedRoles.some(id => roles.has(id))) return false;
  if (allowedChannels.length && !allowedChannels.includes(channel)) return false;
  return true;
}
const rolePosition = member => { const n=Number(member?.roles?.highest?.position); return Number.isFinite(n)?n:-1; };
export function targetSafetyError({actor,target,botMember,guildOwnerId,actorIsBotOwner=false,requireBotHierarchy=true}={}) {
  if(!actor||!target)return 'Could not resolve the moderator or target member.';
  if(actor.id===target.id)return 'You cannot use this action on yourself.';
  if(botMember?.id===target.id)return 'The bot cannot moderate itself.';
  const owner=actor.id===guildOwnerId;
  if(target.id===guildOwnerId)return 'The actual Discord server owner is protected from bot moderation.';
  if(!owner&&!actorIsBotOwner&&rolePosition(target)>=rolePosition(actor))return 'You cannot moderate a member whose highest role is equal to or above yours.';
  if(requireBotHierarchy){if(!botMember)return 'Could not resolve the bot member in this server.';if(rolePosition(target)>=rolePosition(botMember))return 'Move the SK Moderator role above the target member before using this action.';}
  return null;
}
export async function sendSafeDM(userOrMember,payload,{enabled=true,logger=console}={}) {
  if(!enabled)return {sent:false,status:'disabled'};
  // Discord.js GuildMember does not expose User#send; resolve its User first.
  // Accepting either shape prevents moderation notices from silently being skipped.
  const recipient = userOrMember?.user ?? userOrMember;
  if(typeof recipient?.send !== 'function')return {sent:false,status:'unavailable'};
  try{await recipient.send(payload);return {sent:true,status:'sent'};}
  catch(error){const code=Number(error?.code??error?.rawError?.code);if(code===50007){logger.info?.(`[SK DM] Recipient ${recipient.id||'unknown'} has DMs disabled or unavailable.`);return {sent:false,status:'recipient-unavailable'};}logger.warn?.(`[SK DM] Could not deliver notice to ${recipient.id||'unknown'}.`,error);return {sent:false,status:'failed',code:Number.isFinite(code)?code:null};}
}
export async function sendBanNoticeThenBan(userOrMember,payload,banOperation,options={}) {
  if(typeof banOperation!=='function')throw new TypeError('A ban operation is required.');
  // Await Discord's DM acceptance before issuing the ban request; no artificial delay is added.
  const dm=await sendSafeDM(userOrMember,payload,options);
  await banOperation();
  return dm;
}
export function friendlyDiscordError(error) {
  const code=Number(error?.code??error?.rawError?.code);
  if(code===50013||code===50001)return 'The bot is missing a required permission or channel access. Check its role and channel permissions.';
  if(code===50007)return 'The recipient has disabled direct messages.';
  if(code===10007||code===10013)return 'The selected member or user could not be found.';
  if(code===50035)return 'Discord rejected one of the supplied values. Check the command arguments.';
  return String(error?.message||'The action could not be completed.').slice(0,900);
}
