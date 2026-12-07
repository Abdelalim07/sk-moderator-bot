export function buildAllowedMentions({ userIds = [], roleIds = [], allowMassMentions = false } = {}) {
  const unique = values => [...new Set(values.map(String).filter(value => /^\\d{17,20}$/u.test(value)))];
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
  const targetId = String(target || '').replace(/[<#@!>]/gu, '');
  if (!/^\\d{17,20}$/u.test(targetId)) throw new Error('Provide a valid Discord channel or user ID.');
  return { destination: normalized, targetId, content, massMentions };
}

export function mentionIdsFromText(content) {
  const users = [...String(content).matchAll(/<@!?(\\d{17,20})>/gu)].map(match => match[1]);
  const roles = [...String(content).matchAll(/<@&(\\d{17,20})>/gu)].map(match => match[1]);
  return { userIds: [...new Set(users)], roleIds: [...new Set(roles)] };
}
