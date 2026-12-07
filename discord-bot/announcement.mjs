export function buildAllowedMentions({ userIds = [], roleIds = [], allowMassMentions = false } = {}) {
  const unique = values => [...new Set(values.map(String).filter(value => /^\d{17,20}$/u.test(value)))];
  return {
    parse: allowMassMentions ? ['everyone'] : [],
    users: unique(userIds),
    roles: unique(roleIds),
    repliedUser: false,
  };
}

export function parseAnnouncementArgs(args = []) {
  const [destination, target, ...messageParts] = args;
  const normalized = String(destination || '').toLowerCase();
  if (!['channel', 'dm'].includes(normalized)) throw new Error('Choose either "channel" or "dm".');
  const massMentions = messageParts.some(part => String(part).toLowerCase() === '--mass');
  const content = messageParts.filter(part => String(part).toLowerCase() !== '--mass').join(' ').trim();
  if (!content) throw new Error('Announcement text cannot be empty.');
  if (content.length > 2000) throw new Error('Announcement text cannot exceed 2,000 characters.');
  const targetId = String(target || '').replace(/[<#@!>]/gu, '').trim();
  if (normalized === 'dm' && !/^\d{17,20}$/u.test(targetId)) throw new Error('Provide a valid Discord user ID for a direct message.');
  if (normalized === 'channel' && !/^(?:\d{17,20}|[a-z0-9_-]{1,100})$/iu.test(targetId)) throw new Error('Provide a valid text-channel mention, ID, or channel name.');
  return { destination: normalized, targetId, content, massMentions };
}

export function mentionIdsFromText(content) {
  const users = [...String(content).matchAll(/<@!?(\d{17,20})>/gu)].map(match => match[1]);
  const roles = [...String(content).matchAll(/<@&(\d{17,20})>/gu)].map(match => match[1]);
  return { userIds: [...new Set(users)], roleIds: [...new Set(roles)] };
}

export function mentionableToken(mentionable) {
  if (!mentionable || !/^\\d{17,20}$/u.test(String(mentionable.id || ''))) return '';
  return mentionable.user ? '<@' + mentionable.id + '>' : '<@&' + mentionable.id + '>';
}
