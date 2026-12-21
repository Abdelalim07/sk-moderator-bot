export function createBotPrefixInvocation(message, botUserId) {
  const text = String(message?.content || '').trim();
  const id = String(botUserId || '');
  if (!id) return null;
  const match = /^\s*bot(?:[.!?,:;]\s*|\s+|$)([\s\S]*)$/iu.exec(text);
  if (!match) return null;

  const request = String(match[1] || '').trim() || 'Hi';
  const syntheticContent = '<@' + id + '> ' + request;
  const originalMentions = message.mentions || {};
  const originalUsers = originalMentions.users || new Map();
  const users = new Proxy(originalUsers, {
    get(target, property) {
      if (property === 'has') {
        return userId => String(userId) === id || Boolean(target.has?.(userId));
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const mentions = new Proxy(originalMentions, {
    get(target, property) {
      if (property === 'users') return users;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return new Proxy(message, {
    get(target, property, receiver) {
      if (property === 'content') return syntheticContent;
      if (property === 'mentions') return mentions;
      return Reflect.get(target, property, receiver);
    },
  });
}
