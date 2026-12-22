import { EmbedBuilder } from 'discord.js';
import { THEME, CATEGORY_ICONS } from './embed-theme.mjs';
import { SHADOW_KINGS_TAG } from './tag-trigger.mjs';

const LIMITS = Object.freeze({
  title: 256,
  description: 4096,
  author: 256,
  footer: 2048,
  fieldName: 256,
  fieldValue: 1024,
  fields: 25,
  total: 6000,
});

export function truncateText(value, limit, ellipsis = '…') {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  if (limit <= ellipsis.length) return text.slice(0, limit);
  return text.slice(0, limit - ellipsis.length).trimEnd() + ellipsis;
}

function avatarUrl(client) {
  try {
    return client?.user?.displayAvatarURL?.({ extension: 'png', size: 128 }) || undefined;
  } catch {
    return undefined;
  }
}

function safeFields(fields, fixedLength) {
  let budget = Math.max(0, LIMITS.total - fixedLength);
  const output = [];

  for (const field of Array.isArray(fields) ? fields.slice(0, LIMITS.fields) : []) {
    if (!field || budget < 2) break;
    const name = truncateText(field.name || 'Details', LIMITS.fieldName);
    const nameCost = name.length;
    if (budget <= nameCost) break;
    const valueLimit = Math.min(LIMITS.fieldValue, budget - nameCost);
    const value = truncateText(field.value || '—', valueLimit);
    if (!value) continue;
    output.push({ name, value, inline: field.inline === true });
    budget -= nameCost + value.length;
  }

  return output;
}

/**
 * Shared Discord embed constructor. It clamps every user-controlled text
 * segment and keeps the complete embed inside Discord's 6,000-character cap.
 */
export function createEmbed({
  title,
  description = '',
  color = THEME.primary,
  authorName = 'SK MODERATOR • SHADOW KINGS',
  iconURL,
  thumbnailURL,
  imageURL,
  footerIconURL,
  footer = 'Dev by Abdelalim • SK Moderator',
  timestamp = true,
  fields = [],
} = {}) {
  const safeTitle = truncateText(title || 'SK Moderator', LIMITS.title);
  const safeAuthor = truncateText(authorName, LIMITS.author);
  const safeFooter = truncateText(footer, LIMITS.footer);
  const descriptionBudget = Math.max(0, LIMITS.total - safeTitle.length - safeAuthor.length - safeFooter.length);
  const safeDescription = truncateText(description, Math.min(LIMITS.description, descriptionBudget));
  const safeFieldsList = safeFields(
    fields,
    safeTitle.length + safeDescription.length + safeAuthor.length + safeFooter.length
  );

  const card = new EmbedBuilder()
    .setAuthor({ name: safeAuthor, ...(iconURL ? { iconURL } : {}) })
    .setTitle(safeTitle)
    .setColor(Number.isInteger(color) ? color : THEME.primary)
    .setFooter({ text: safeFooter, ...(footerIconURL ? { iconURL: footerIconURL } : {}) });

  if (safeDescription) card.setDescription(safeDescription);
  if (safeFieldsList.length) card.addFields(safeFieldsList);
  if (thumbnailURL) card.setThumbnail(thumbnailURL);
  if (imageURL) card.setImage(imageURL);
  if (timestamp) card.setTimestamp();
  return card;
}

export function statusEmbed(type, title, description, {
  client,
  fields = [],
  thumbnail = false,
  thumbnailURL,
  imageURL,
  footer,
  authorName,
} = {}) {
  const avatar = avatarUrl(client);
  const palette = THEME[type] ?? THEME.primary;
  const build = process.env.BOT_BUILD || process.env.npm_package_version || 'SK build';
  return createEmbed({
    title,
    description,
    color: palette,
    authorName: authorName || 'SK MODERATOR • SHADOW KINGS',
    iconURL: avatar,
    thumbnailURL: thumbnailURL ?? (thumbnail ? avatar : undefined),
    imageURL,
    footerIconURL: avatar,
    footer: footer || 'Dev by Abdelalim • ' + build,
    fields,
  });
}

export function overviewHelpEmbed({ prefix, commandCount, groups, client }) {
  const fields = (groups || []).map(group => ({
    name: (CATEGORY_ICONS[group.key] || '◈') + '  ' + group.label + '  ·  ' +
      String(group.countLabel ?? group.count ?? group.displayCommands?.length ?? group.commands?.length ?? 0) + '  ·  ' + group.access,
    value: (group.displayCommands || group.commands || [])
      .map(command => '`' + String(command) + '`')
      .join('  ·  ') || 'No commands registered.',
    inline: false,
  }));

  return statusEmbed('primary', 'Command Center',
    'Moderation, channel controls, live player tracking, and server operations.\n\n' +
    'Prefix: `' + String(prefix) + '`  ·  Commands: `' + String(commandCount) +
    '`  ·  Details: `' + String(prefix) + 'help <command>`',
    { client, thumbnail: true, fields });
}

export function categoryHelpEmbed({ category, prefix, entries, client }) {
  const fields = (entries || []).map(entry => ({
    name: '`' + prefix + entry.name + '`  ·  ' + entry.access,
    value: truncateText(
      entry.summary + '\nSyntax: `' + prefix + entry.usage + '`' +
      '\nAliases: ' + (entry.aliases?.length ? entry.aliases.map(value => '`' + value + '`').join(' · ') : '—') +
      '\nExample: `' + prefix + entry.example + '`',
      LIMITS.fieldValue
    ),
    inline: false,
  }));

  return statusEmbed('primary', category + ' Commands',
    'Command reference · prefix `' + prefix + '`',
    { client, thumbnail: true, fields });
}

export function commandHelpEmbed({ name, prefix, doc, aliases = [], client }) {
  return statusEmbed('primary', prefix + name,
    doc.summary,
    {
      client,
      thumbnail: true,
      fields: [
        { name: 'Syntax', value: '`' + prefix + doc.usage + '`' },
        { name: 'Access / Permissions', value: doc.access },
        { name: 'Aliases', value: aliases.length ? aliases.map(value => '`' + value + '`').join(' · ') : 'None' },
        { name: 'Example', value: '`' + prefix + doc.example + '`' },
      ],
    });
}

export function modActionEmbed({ action, target, moderator, reason, duration, caseId, client }) {
  const fields = [
    { name: 'Target', value: String(target || 'Unknown') },
    { name: 'Moderator', value: String(moderator || 'Unknown') },
    ...(reason ? [{ name: 'Reason', value: String(reason) }] : []),
    ...(duration ? [{ name: 'Duration', value: String(duration) }] : []),
    ...(caseId ? [{ name: 'Case', value: String(caseId) }] : []),
  ];
  return statusEmbed('success', String(action || 'Moderation action') + ' completed',
    'The moderation action was recorded by SK Moderator.', { client, fields });
}

export function banNoticeEmbed({ client, serverName, reason, customMessage } = {}) {
  const server = String(serverName || 'Shadow Kings').trim() || 'Shadow Kings';
  const message = String(customMessage || '').trim();
  return createEmbed({
    title: '╭── ✦ 𝐁𝐀𝐍 𝐍𝐎𝐓𝐈𝐂𝐄 ✦ ──╮',
    description: message || 'You have been banned from ' + server + '.',
    color: THEME.danger,
    authorName: '⚜ 𝐒𝐇𝐀𝐃𝐎𝐖 𝐊𝐈𝐍𝐆𝐒 • 𝐎𝐅𝐅𝐈𝐂𝐈𝐀𝐋 ⚜',
    iconURL: avatarUrl(client),
    footerIconURL: avatarUrl(client),
    footer: 'Ѕᴋ↝  •  SHADOW KINGS MODERATION',
    fields: [
      { name: '✧ SERVER', value: server, inline: true },
      { name: '✧ REASON', value: String(reason || 'No reason provided'), inline: true },
    ],
  });
}

export const EMBED_LIMITS = LIMITS;

export const SHADOW_KINGS_ECP_IMAGE_URL = 'https://raw.githubusercontent.com/Abdelalim07/sk-moderator-bot/master/assets/shadow-kings-ecp.png';

export function shadowKingsTagEmbed(client) {
  return statusEmbed(
    'primary',
    'Official Shadow Kings Tag',
    '👑 Wear the Shadow Kings identity with pride.\nCopy the exact tag below and add it to your in-game name.',
    {
      client,
      imageURL: SHADOW_KINGS_ECP_IMAGE_URL,
      authorName: 'SHADOW KINGS • CLAN IDENTITY',
      footer: 'Ѕᴋ↝  •  ONE IDENTITY. ONE KINGDOM.',
      fields: [
        { name: 'ECP Shape', value: 'The original ECP artwork displayed as the banner.', inline: true },
        { name: 'Ship color', value: '🔵 Blue', inline: true },
        { name: 'COPY & PASTE', value: '```\n' + SHADOW_KINGS_TAG + '\n```' },
        { name: 'THE SHADOW KINGS STANDARD', value: 'ONE CLAN. ONE STANDARD. STAND TOGETHER.' },
      ],
    },
  );
}
