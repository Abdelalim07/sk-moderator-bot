export const MAX_BAN_DM_MESSAGE_LENGTH = 1800;

export function parseBanCommandArguments(args = []) {
  const values = Array.isArray(args) ? args.map(value => String(value ?? '')) : [];
  const target = String(values[0] || '').trim();
  const remaining = values.slice(1);
  const dmFlags = new Set(['--dm', '--dm-message']);
  const flagIndexes = remaining
    .map((value, index) => dmFlags.has(value.trim().toLowerCase()) ? index : -1)
    .filter(index => index >= 0);

  if (flagIndexes.length > 1) throw new Error('Use only one DM option: --dm "message".');
  const dmIndex = flagIndexes[0];
  const reasonParts = dmIndex === undefined ? remaining : remaining.slice(0, dmIndex);
  const dmMessage = dmIndex === undefined ? '' : remaining.slice(dmIndex + 1).join(' ').trim();

  if (dmIndex !== undefined && !dmMessage) {
    throw new Error('Add the message after --dm, for example: --dm "You were banned for repeated spam."');
  }
  if (dmMessage.length > MAX_BAN_DM_MESSAGE_LENGTH) {
    throw new Error('A ban DM message must be at most ' + MAX_BAN_DM_MESSAGE_LENGTH + ' characters.');
  }

  return {
    target,
    reason: reasonParts.join(' ').trim() || 'No reason provided',
    dmMessage
  };
}
