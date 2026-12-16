import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchRooms } from '../discord-bot/tracker.mjs';

test('tracking falls through a populated host list with no live rooms to a feed with trackable players', async () => {
  const previousFetch = globalThis.fetch;
  const requested = [];
  const address = '203.0.113.12:443';
  const compositeId = '741@' + address;
  const now = new Date().toISOString();

  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    requested.push(path);
    const payloads = {
      '/api/radar/official/simstatus': [{
        address: '198.51.100.7:443',
        location: 'Europe',
        systems: [],
      }],
      '/api/radar/community/simstatus': [{
        address,
        location: 'Europe',
        systems: [{
          id: 741,
          name: 'Tracking Test Room',
          mode: 'team',
          players: 1,
          time: 120,
        }],
      }],
      '/api/radar/pixel/games': [{
        compositeId,
        updatedAt: now,
        players: { one: { player_name: '[SK] Abdelalim' } },
      }],
    };
    if (!(path in payloads)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(payloads[path]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const rooms = await fetchRooms();
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].id, compositeId);
    assert.equal(rooms[0].name, 'Tracking Test Room');
    assert.deepEqual(rooms[0].players, ['[SK] Abdelalim']);
    assert.equal(rooms[0].players.some(name => name.toLowerCase().includes('abdelalim')), true);
    assert.ok(requested.includes('/api/radar/official/simstatus'));
    assert.ok(requested.includes('/api/radar/community/simstatus'));
    assert.ok(requested.includes('/api/radar/pixel/games'));
    assert.equal(requested.includes('/api/radar/pixel/simstatus'), false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
