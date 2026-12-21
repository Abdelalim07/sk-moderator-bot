import test from 'node:test';
import assert from 'node:assert/strict';
import { addCustomAlias, parseCommand, removeCustomAlias } from '../discord-bot/command-parser.mjs';
import { buildAllowedMentions, mentionIdsFromText, parseAnnouncementArgs, mentionableToken } from '../discord-bot/announcement.mjs';
import { formatDuration, gameDurationLabel, isDeliveryComplete, normalizePlayerName, isValidTrackerName, normalizeRooms, trackerDestinations, trackerSessionExpired } from '../discord-bot/tracker-core.mjs';
import { isAdmin, isModerator } from '../discord-bot/policy.mjs';

const commands = { clear: ['clear', 'مسح'], track: ['track'], announce: ['announce', 'broadcast'], role: ['role', 'give'], newgamedetect: ['newgamedetect', 'newdetect'] };

test('prefix-free and prefixed custom aliases share the same command mapping', () => {
  const config = { prefix: '!', aliases: { clear: ['Cls'] } };
  assert.deepEqual(parseCommand('Cls 20', config, commands), { name: 'clear', args: ['20'], source: 'custom-alias', prefixed: false });
  assert.deepEqual(parseCommand('cLs "two words"', config, commands), { name: 'clear', args: ['two words'], source: 'custom-alias', prefixed: false });
  assert.deepEqual(parseCommand('!Cls 10', config, commands), { name: 'clear', args: ['10'], source: 'custom-alias', prefixed: true });
  assert.deepEqual(parseCommand('!clear 5', config, commands), { name: 'clear', args: ['5'], source: 'prefix', prefixed: true });
  assert.equal(parseCommand('hello everyone', config, commands), null);
  assert.equal(parseCommand('clear 5', config, commands), null);
  assert.deepEqual(parseCommand('give @user +Verified', config, commands), { name: 'role', args: ['@user', '+Verified'], source: 'built-in-alias', prefixed: false });
  assert.deepEqual(parseCommand('newdetect on channel #alerts @here', config, commands), { name: 'newgamedetect', args: ['on', 'channel', '#alerts', '@here'], source: 'built-in-alias', prefixed: false });
  assert.equal(parseCommand('role @user +Verified', config, commands), null);
});

test('custom alias add/remove rejects built-in and duplicate aliases', () => {
  const existing = { clear: [] };
  const next = addCustomAlias(existing, 'clear', 'Cls', commands);
  assert.deepEqual(next.clear, ['Cls']);
  assert.throws(() => addCustomAlias(next, 'track', 'Cls', commands), /already assigned/);
  assert.throws(() => addCustomAlias(next, 'clear', 'clear', commands), /conflicts/);
  assert.deepEqual(removeCustomAlias(next, 'clear', 'cls', commands).clear, []);
});

test('administrator authorization is independent from moderator authorization', () => {
  const roleMember = { id: '123', permissions: { has: value => value === 'ManageGuild' }, roles: { cache: new Map([['mod', {}]]) } };
  const adminRole = { id: '456', permissions: { has: value => false }, roles: { cache: new Map([['admin', {}]]) } };
  assert.equal(isModerator(roleMember, { modRoles: ['mod'] }), true);
  assert.equal(isAdmin(roleMember, { adminRoles: ['admin'] }, 'owner'), false);
  assert.equal(isAdmin(adminRole, { adminRoles: ['admin'] }, 'owner'), true);
  assert.equal(isAdmin({ ...adminRole, id: 'owner', roles: { cache: new Map() } }, {}, 'owner'), true);
});

test('tracking consumes the SK Serverlist grouped simstatus and Pixelmelt roster contract', () => {
  const address = '203.0.113.12:443';
  const rooms = normalizeRooms([{
    address,
    location: 'Europe',
    current_players: 3,
    systems: [{
      id: 741,
      name: 'SK Public Arena',
      mode: 'team',
      players: 3,
      time: 865,
      open: true,
      unlisted: false,
    }],
  }], [{
    compositeId: '741@' + address,
    name: 'SK Public Arena',
    updatedAt: new Date().toISOString(),
    players: {
      one: { player_name: '[SK] Abdelalim' },
      two: { player_name: 'PilotTwo' },
      three: { name: 'PilotThree' },
    },
  }]);
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].id, '741@' + address);
  assert.equal(rooms[0].name, 'SK Public Arena');
  assert.equal(rooms[0].mode, 'team');
  assert.equal(rooms[0].region, 'Europe');
  assert.equal(rooms[0].count, 3);
  assert.deepEqual(rooms[0].players, ['[SK] Abdelalim', 'PilotTwo', 'PilotThree']);
  assert.equal(rooms[0].durationSeconds, 865);
  assert.equal(rooms[0].link, 'https://starblast.io/#741@' + address);
  assert.equal(gameDurationLabel(rooms[0], '2026-12-07T12:00:00.000Z'), 'Game duration: 00:14:25');
});

test('tracker names reject empty and legacy undefined placeholders', () => {
  assert.equal(isValidTrackerName('PilotOne'), true);
  assert.equal(isValidTrackerName('[SK] PilotOne'), true);
  for (const invalid of [undefined, null, '', '   ', 'undefined', 'NULL', 'NaN', '[object Object]']) {
    assert.equal(isValidTrackerName(invalid), false, String(invalid));
  }
});

test('tracking normalizes clan-tagged names and reliable room fields', () => {
  assert.equal(normalizePlayerName('[SK] Abdelalim'), 'abdelalim');
  const rooms = normalizeRooms({ rooms: [{ id: 'r1', name: 'EU Room', mode: 'Team Mode', players: ['[SK] Abdelalim'], startTime: '2026-12-07T10:00:00Z', link: 'https://example.com/room/r1' }] });
  assert.equal(rooms[0].name, 'EU Room');
  assert.equal(rooms[0].startedAt, '2026-12-07T10:00:00.000Z');
  assert.equal(rooms[0].players[0], '[SK] Abdelalim');
  assert.equal(formatDuration(3_723_000), '01:02:03');
  assert.match(gameDurationLabel({}, '2026-12-07T10:00:00Z', Date.parse('2026-12-07T10:01:05Z')), /Observed by SK for: 00:01:05/);
  assert.equal(gameDurationLabel({ durationSeconds: 95 }, '2026-12-07T10:00:00Z', Date.parse('2026-12-07T10:05:00Z')), 'Game duration: 00:01:35');
});

test('tracking completion requires every selected destination', () => {
  assert.deepEqual(trackerDestinations({ destination: 'both' }), ['channel', 'dm']);
  assert.equal(isDeliveryComplete({ destination: 'both' }, { channel: { sent: true }, dm: { sent: false } }), false);
  assert.equal(isDeliveryComplete({ destination: 'channel' }, { channel: { sent: true } }), true);
  assert.deepEqual(trackerDestinations({ destination: 'dm' }), ['dm']);
});

test('announcement parsing and real mention allowlists are explicit', () => {
  assert.deepEqual(parseAnnouncementArgs(['channel', '<#12345678901234567>', 'Hello', 'world', '--mass']), {
    destination: 'channel', targetId: '12345678901234567', content: 'Hello world', massMentions: true
  });
  assert.throws(() => parseAnnouncementArgs(['dm', 'not-a-user', 'Hello']), /valid Discord/);
  assert.deepEqual(parseAnnouncementArgs(['channel', '#game-alerts', 'Hello']), { destination: 'channel', targetId: 'game-alerts', content: 'Hello', massMentions: false });
  assert.deepEqual(mentionIdsFromText('Hi <@12345678901234567> <@&12345678901234568>'), {
    userIds: ['12345678901234567'], roleIds: ['12345678901234568']
  });
  assert.deepEqual(buildAllowedMentions({ userIds: ['12345678901234567'], roleIds: ['12345678901234568'] }), {
    parse: [], users: ['12345678901234567'], roles: ['12345678901234568'], repliedUser: false
  });
  assert.deepEqual(buildAllowedMentions({ allowMassMentions: true }).parse, ['everyone']);
});

test('Discord mentionable selections preserve the actual user or role type', () => {
  assert.equal(mentionableToken({ id: '12345678901234567', user: { id: '12345678901234567' } }), '<@12345678901234567>');
  assert.equal(mentionableToken({ id: '12345678901234568', name: 'Announcements' }), '<@&12345678901234568>');
  assert.equal(mentionableToken(null), '');
});

test('tracker sessions tolerate one or two delayed roster refreshes before declaring a leave', () => {
  const now = Date.parse('2026-12-07T12:00:30.000Z');
  const session = { lastSeenAt: '2026-12-07T12:00:00.000Z' };
  assert.equal(trackerSessionExpired(session, now, 24_000), true);
  assert.equal(trackerSessionExpired(session, now - 10_000, 24_000), false);
});
