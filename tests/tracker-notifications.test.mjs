import test from 'node:test';
import assert from 'node:assert/strict';
import { trackerNotice, announceNewGame, detectNewGames } from '../discord-bot/tracker.mjs';
import { missingTrackerSessions, extractVerifiedGameLink } from '../discord-bot/tracker-core.mjs';
import { THEME } from '../discord-bot/embed-theme.mjs';
import {
  DEFAULT_TRACKER_CHANNEL_ID,
  formatDuration,
  isVerifiedGameUrl,
  trackerDestinationChannelId,
  trackerSessionDurationMs,
  trackerSessionExpired,
} from '../discord-bot/tracker-core.mjs';

test('tracker destination preserves explicit channels and follows the saved default when omitted', () => {
  const config = { tracking: { defaultChannelId: DEFAULT_TRACKER_CHANNEL_ID } };
  assert.equal(trackerDestinationChannelId({ channelId: '123456789012345678' }, config), '123456789012345678');
  assert.equal(trackerDestinationChannelId({}, config), DEFAULT_TRACKER_CHANNEL_ID);
  config.tracking.defaultChannelId = '1580179966505787405';
  assert.equal(trackerDestinationChannelId({ sourceChannelId: '123456789012345678' }, config), '1580179966505787405');
  assert.equal(trackerDestinationChannelId({}, {}), DEFAULT_TRACKER_CHANNEL_ID);
});

test('Join Game accepts only HTTPS links on trusted Starblast or SK serverlist hosts', () => {
  assert.equal(isVerifiedGameUrl('https://starblast.io/#123@127.0.0.1:3000'), true);
  assert.equal(isVerifiedGameUrl('https://eu.starblast.io/'), true);
  assert.equal(isVerifiedGameUrl('https://sk-serverlist.pages.dev/room/123'), true);
  assert.equal(isVerifiedGameUrl('http://starblast.io/'), false);
  assert.equal(isVerifiedGameUrl('https://starblast.io.attacker.example/'), false);
  assert.equal(isVerifiedGameUrl('https://attacker.example/'), false);
  assert.equal(isVerifiedGameUrl('https://user:pass@starblast.io/'), false);
  assert.equal(isVerifiedGameUrl('javascript:alert(1)'), false);
  assert.equal(isVerifiedGameUrl('not a URL'), false);
});

test('player session duration uses first and last observed presence timestamps', () => {
  assert.equal(trackerSessionDurationMs({
    observedAt: '2026-12-09T10:00:00.000Z',
    lastSeenAt: '2026-12-09T10:02:03.000Z',
  }), 123000);
  assert.equal(trackerSessionDurationMs({
    observedAt: '2026-12-09T10:02:00.000Z',
    lastSeenAt: '2026-12-09T10:00:00.000Z',
  }), 0);
  assert.equal(trackerSessionDurationMs({ observedAt: 'invalid', lastSeenAt: 'invalid' }), 0);
  assert.equal(formatDuration(123000), '00:02:03');
});


test('tracker notices use the joined/left states and retain the verified game link', () => {
  const room = {
    id: '741@203.0.113.12:443',
    roomId: '741',
    name: 'Tracking Test Room',
    mode: 'team',
    region: 'Europe',
    count: 45,
    link: 'https://starblast.io/#741@203.0.113.12:443',
    durationSeconds: 628,
  };
  const observedAt = '2026-12-21T00:00:00.000Z';
  const joined = trackerNotice(null, room, 'MO KOKO', observedAt);
  const joinedEmbed = joined.embeds[0].toJSON();

  assert.equal(joinedEmbed.title, 'Player Joined');
  assert.equal(joinedEmbed.color, THEME.success);
  assert.equal(joinedEmbed.fields.find(field => field.name === 'GAME LINK')?.value,
    '[Open Game Room](' + room.link + ')');
  const joinedButtons = joined.components[0].toJSON().components;
  assert.equal(joinedButtons.length, 2);
  assert.equal(joinedButtons[0].url, room.link);
  assert.equal(joinedButtons[0].label, 'Join Game');
  assert.equal(joinedButtons[1].custom_id, 'sk-tracker-copy-link');
  assert.equal(joinedButtons[1].label, 'Copy');

  const left = trackerNotice(null, room, 'MO KOKO', observedAt, {
    left: true,
    sessionDurationMs: 628000,
  });
  const leftEmbed = left.embeds[0].toJSON();

  assert.equal(leftEmbed.title, 'Player Left');
  assert.equal(leftEmbed.color, THEME.danger);
  assert.equal(leftEmbed.fields.find(field => field.name === 'GAME LINK')?.value,
    '[Open Game Room](' + room.link + ')');
  const leftButtons = left.components[0].toJSON().components;
  assert.equal(leftButtons.length, 2);
  assert.equal(leftButtons[0].url, room.link);
  assert.equal(leftButtons[0].label, 'Open Game');
  assert.equal(leftButtons[1].custom_id, 'sk-tracker-copy-link');
  assert.equal(leftButtons[1].label, 'Copy');
});


test('new-game detector establishes a baseline and alerts only a room first seen on the next poll', async () => {
  const channelMessages = [];
  const channel = {
    isTextBased: () => true,
    send: async payload => { channelMessages.push(payload); return { id: 'new-room-alert' }; }
  };
  const guild = { channels: { cache: new Map([['123456789012345678', channel]]) } };
  const client = { guilds: { cache: new Map([['223456789012345678', guild]]) } };
  const state = {
    guilds: {
      '223456789012345678': {
        id: '223456789012345678',
        newGameDetect: {
          enabled: true,
          destination: 'channel',
          channelId: '123456789012345678',
          mention: ''
        }
      }
    },
    pendingNewGames: [],
    newGameDelivered: {}
  };
  const existing = { id: 'existing-room', name: 'Already running', mode: 'team', region: 'Europe', count: 3, link: '' };
  const created = { id: 'brand-new-room', name: 'Fresh survival room', mode: 'survival', region: 'Asia', count: 1, link: '' };

  const baseline = await detectNewGames([existing], {
    state,
    previousRoomIds: new Set(),
    initialized: false,
    client
  });
  assert.deepEqual(baseline, []);
  assert.equal(channelMessages.length, 0);

  const nextPoll = await detectNewGames([existing, created], {
    state,
    previousRoomIds: new Set([existing.id]),
    initialized: true,
    client
  });
  assert.deepEqual(nextPoll.map(room => room.id), [created.id]);
  assert.equal(channelMessages.length, 1);
  assert.equal(channelMessages[0].embeds[0].toJSON().title, 'New SK Game Detected');
  assert.deepEqual(state.pendingNewGames, []);
  assert.ok(state.newGameDelivered[created.id].includes('223456789012345678:channel'));
});

test('new-game alerts reach the configured channel and DM, and retry only the failed destination', async () => {
  const channelMessages = [];
  const dmMessages = [];
  let dmAvailable = false;
  const channel = {
    isTextBased: () => true,
    send: async payload => { channelMessages.push(payload); return { id: 'channel-message' }; }
  };
  const recipient = {
    bot: false,
    send: async payload => {
      dmMessages.push(payload);
      if (!dmAvailable) throw new Error('DMs are closed');
      return { id: 'dm-message' };
    }
  };
  const guild = { channels: { cache: new Map([['123456789012345678', channel]]) } };
  const client = {
    guilds: { cache: new Map([['223456789012345678', guild]]) },
    users: { fetch: async id => id === '323456789012345678' ? recipient : null }
  };
  const state = {
    guilds: {
      '223456789012345678': {
        id: '223456789012345678',
        newGameDetect: {
          enabled: true,
          destination: 'both',
          channelId: '123456789012345678',
          recipientId: '323456789012345678',
          mention: '@here'
        }
      }
    },
    newGameDelivered: {}
  };
  const room = {
    id: 'new-room-2026-01',
    name: 'New Survival Room',
    mode: 'survival',
    region: 'Europe',
    count: 3,
    link: 'https://starblast.io/#741@127.0.0.1:3000'
  };

  const firstPass = await announceNewGame(room, { state, client });
  assert.equal(firstPass, false);
  assert.equal(channelMessages.length, 1);
  assert.equal(dmMessages.length, 1);
  assert.equal(channelMessages[0].content, '@here');
  assert.deepEqual(channelMessages[0].allowedMentions.parse, ['everyone']);
  assert.equal(channelMessages[0].embeds[0].toJSON().title, 'New SK Game Detected');
  assert.ok(state.newGameDelivered[room.id].includes('223456789012345678:channel'));
  assert.equal(state.newGameDelivered[room.id].includes('223456789012345678:dm:323456789012345678'), false);

  dmAvailable = true;
  const retry = await announceNewGame(room, { state, client });
  assert.equal(retry, true);
  assert.equal(channelMessages.length, 1);
  assert.equal(dmMessages.length, 2);
  assert.equal(dmMessages[1].embeds[0].toJSON().title, 'New SK Game Detected');
  assert.ok(state.newGameDelivered[room.id].includes('223456789012345678:dm:323456789012345678'));
});

test('new-game DM-only delivery does not require a guild text channel', async () => {
  const sent = [];
  const recipient = { bot: false, send: async payload => { sent.push(payload); } };
  const client = {
    guilds: { cache: new Map() },
    users: { fetch: async () => recipient }
  };
  const state = {
    guilds: {
      '223456789012345678': {
        id: '223456789012345678',
        newGameDetect: {
          enabled: true,
          destination: 'dm',
          channelId: '',
          recipientId: '323456789012345678'
        }
      }
    },
    newGameDelivered: {}
  };
  const room = { id: 'dm-room', name: 'DM-only room', mode: 'team', region: 'Asia', count: 2, link: '' };

  assert.equal(await announceNewGame(room, { state, client }), true);
  assert.equal(sent.length, 1);
  assert.ok(state.newGameDelivered[room.id].includes('223456789012345678:dm:323456789012345678'));
});

test('copy-link extraction accepts only verified URLs from the tracker game-link field', () => {
  assert.equal(
    extractVerifiedGameLink('[Open Game Room](https://starblast.io/#741@203.0.113.12:443)'),
    'https://starblast.io/#741@203.0.113.12:443'
  );
  assert.equal(extractVerifiedGameLink('[Open Game Room](https://attacker.example/steal)'), null);
  assert.equal(extractVerifiedGameLink('Unavailable'), null);
  assert.equal(extractVerifiedGameLink('[Open Game Room](javascript:alert(1))'), null);
});

test('tracker sessions are finalized on the first successful poll where the player is missing', () => {
  const sessions = {
    'tracker-a:room-a:pilot': { playerName: 'Pilot' },
    'tracker-b:room-b:wing': { playerName: 'Wing' },
  };
  const present = new Set(['tracker-b:room-b:wing']);
  assert.deepEqual(missingTrackerSessions(sessions, present), [
    ['tracker-a:room-a:pilot', { playerName: 'Pilot' }],
  ]);
  assert.deepEqual(missingTrackerSessions(sessions, new Set()), Object.entries(sessions));
});


test('trackerSessionExpired uses zero grace by default', () => {
  const lastSeenAt = '2026-12-21T00:00:00.000Z';
  assert.equal(trackerSessionExpired({ lastSeenAt }, Date.parse(lastSeenAt) + 1), true);
});
