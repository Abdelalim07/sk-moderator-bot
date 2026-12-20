export const THEME = Object.freeze({
  primary: 0x2b8cff,
  success: 0x22c55e,
  warning: 0xf59e0b,
  danger: 0xef4444,
  neutral: 0x475569,
});

export const CATEGORY_ICONS = Object.freeze({
  overview: '◈',
  moderation: '◆',
  members: '▦',
  tools: '⌘',
  administration: '▣',
});

export function statusTypeFromColor(color) {
  const value = typeof color === 'string' && /^#?[0-9a-f]{6}$/iu.test(color)
    ? Number.parseInt(color.replace(/^#/u, ''), 16)
    : Number(color);

  if ([THEME.success, 0x23a55a].includes(value)) return 'success';
  if ([THEME.warning, 0xf59e0b].includes(value)) return 'warning';
  if ([THEME.danger, 0xef4444].includes(value)) return 'danger';
  if (value === THEME.neutral) return 'neutral';
  return 'primary';
}
