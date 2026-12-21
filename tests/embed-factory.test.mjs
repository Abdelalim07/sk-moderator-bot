import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmbed, statusEmbed, overviewHelpEmbed, categoryHelpEmbed, commandHelpEmbed, modActionEmbed, shadowKingsTagEmbed, SHADOW_KINGS_ECP_IMAGE_URL, EMBED_LIMITS } from '../discord-bot/embed-factory.mjs';
import { THEME } from '../discord-bot/embed-theme.mjs';

function textLength(embed) {
  return [
    embed.title || '',
    embed.description || '',
    embed.author?.name || '',
    embed.footer?.text || '',
    ...(embed.fields || []).flatMap(field => [field.name || '', field.value || '']),
  ].reduce((sum, value) => sum + value.length, 0);
}

test('central embed factory obeys Discord per-field and aggregate content limits', () => {
  const card = createEmbed({
    title: 'T'.repeat(500),
    description: 'D'.repeat(5000),
    authorName: 'A'.repeat(500),
    footer: 'F'.repeat(3000),
    fields: Array.from({ length: 40 }, (_, index) => ({
      name: 'N'.repeat(400) + index,
      value: 'V'.repeat(1800),
    })),
  }).toJSON();

  const fields = card.fields || [];
  assert.ok(card.title.length <= EMBED_LIMITS.title);
  assert.ok((card.description || '').length <= EMBED_LIMITS.description);
  assert.ok(card.author.name.length <= EMBED_LIMITS.author);
  assert.ok(card.footer.text.length <= EMBED_LIMITS.footer);
  assert.ok(fields.length <= EMBED_LIMITS.fields);
  for (const field of fields) {
    assert.ok(field.name.length <= EMBED_LIMITS.fieldName);
    assert.ok(field.value.length <= EMBED_LIMITS.fieldValue);
  }
  assert.ok(textLength(card) <= EMBED_LIMITS.total);

  const dense = createEmbed({
    title: 'Tracker details',
    description: 'Safe compact description.',
    fields: Array.from({ length: 40 }, (_, index) => ({
      name: 'N'.repeat(500) + index,
      value: 'V'.repeat(1800),
    })),
  }).toJSON();
  assert.ok((dense.fields || []).length <= EMBED_LIMITS.fields);
  for (const field of dense.fields || []) {
    assert.ok(field.name.length <= EMBED_LIMITS.fieldName);
    assert.ok(field.value.length <= EMBED_LIMITS.fieldValue);
  }
  assert.ok(textLength(dense) <= EMBED_LIMITS.total);
});

test('status embeds use the semantic theme colors and dynamic bot avatar', () => {
  const client = { user: { displayAvatarURL: () => 'https://cdn.example/avatar.png' } };
  const success = statusEmbed('success', 'Saved', 'The change was saved.', { client }).toJSON();
  const danger = statusEmbed('danger', 'Blocked', 'The action was blocked.', { client }).toJSON();

  assert.equal(success.color, THEME.success);
  assert.equal(danger.color, THEME.danger);
  assert.equal(success.author.icon_url, 'https://cdn.example/avatar.png');
  assert.equal(success.footer.icon_url, 'https://cdn.example/avatar.png');
  assert.match(success.footer.text, /Dev by Abdelalim/u);
});

test('help overview reflects the live prefix and dynamic command count', () => {
  const card = overviewHelpEmbed({
    prefix: '$',
    commandCount: 28,
    client: { user: { displayAvatarURL: () => 'https://cdn.example/avatar.png' } },
    groups: [
      { key: 'moderation', label: 'Moderation', countLabel: 8, access: 'Staff', displayCommands: ['ban', 'kick'] },
      { key: 'members', label: 'Members & Channels', countLabel: 8, access: 'Staff', displayCommands: ['role', 'give'] },
    ],
  }).toJSON();

  assert.equal(card.title, 'Command Center');
  assert.match(card.description, /Prefix: \u0060\$\u0060/u);
  assert.match(card.description, /Commands: \u006028\u0060/u);
  assert.ok(card.fields.some(field => field.name.includes('Members & Channels  ·  8  ·  Staff')));
  assert.ok(card.thumbnail.url.includes('/avatar.png'));
});

test('Shadow Kings tag embed presents the exact copy-paste tag with branded styling', () => {
  const client = { user: { displayAvatarURL: () => 'https://cdn.example/avatar.png' } };
  const card = shadowKingsTagEmbed(client).toJSON();

  assert.equal(card.title, 'Official Shadow Kings Tag');
  assert.equal(card.color, THEME.primary);
  assert.match(card.description, /Shadow Kings identity/u);
  assert.equal(card.author.name, 'SHADOW KINGS • CLAN IDENTITY');
  assert.equal(card.author.icon_url, 'https://cdn.example/avatar.png');
  assert.equal(card.footer.text, 'Ѕᴋ↝  •  ONE IDENTITY. ONE KINGDOM.');
  assert.equal(card.image.url, SHADOW_KINGS_ECP_IMAGE_URL);
  assert.equal(card.thumbnail, undefined, 'the ECP artwork is a full-width banner, not a thumbnail');
  assert.equal(card.footer.icon_url, 'https://cdn.example/avatar.png');

  const ecpShapeField = card.fields.find(field => field.name === 'ECP Shape');
  assert.equal(ecpShapeField.value, 'The original ECP artwork displayed as the banner.');
  const shipColorField = card.fields.find(field => field.name === 'Ship color');
  assert.equal(shipColorField.value, '🔵 Blue');

  const copyField = card.fields.find(field => field.name === 'COPY & PASTE');
  assert.ok(copyField, 'the embed includes a dedicated copy-and-paste field');
  assert.equal(copyField.value, '```\nЅᴋ↝\n```');
  assert.ok(textLength(card) <= EMBED_LIMITS.total);
});

test('category, command and moderation builders preserve structured detail sections', () => {
  const category = categoryHelpEmbed({
    category: 'Tracking',
    prefix: '$',
    entries: [{
      name: 'track',
      summary: 'Watch a Starblast player.',
      usage: 'track "Player" forever both',
      access: 'Everyone',
      aliases: ['تتبع'],
      example: 'track "Pilot" forever both',
    }],
  }).toJSON();
  assert.equal(category.fields.length, 1);
  assert.match(category.fields[0].value, /Syntax: \u0060\$track/u);
  assert.match(category.fields[0].value, /Aliases:/u);

  const command = commandHelpEmbed({
    name: 'ban', prefix: '$',
    doc: { summary: 'Ban a server member.', usage: 'ban @user [reason]', access: 'Moderator', example: 'ban @user spam' },
    aliases: ['حظر'],
  }).toJSON();
  assert.deepEqual(command.fields.map(field => field.name), ['Syntax', 'Access / Permissions', 'Aliases', 'Example']);

  const action = modActionEmbed({ action: 'Ban', target: 'Pilot', moderator: 'Staff', reason: 'Spam' }).toJSON();
  assert.equal(action.color, THEME.success);
  assert.ok(action.fields.some(field => field.name === 'Target'));
});
