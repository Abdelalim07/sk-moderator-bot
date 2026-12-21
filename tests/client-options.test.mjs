import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayIntentBits, Partials } from 'discord.js';
import { createDiscordClientOptions } from '../discord-bot/client-options.mjs';

test('Discord client subscribes to direct messages and preserves channel partials', () => {
  const options = createDiscordClientOptions();

  assert.ok(options.intents.includes(GatewayIntentBits.DirectMessages));
  assert.ok(options.intents.includes(GatewayIntentBits.GuildMessages));
  assert.ok(options.partials.includes(Partials.Channel));
  assert.ok(options.partials.includes(Partials.Message));
  assert.ok(options.partials.includes(Partials.User));
});

test('Discord client retains the existing guild intents without enabling extra privileged intents', () => {
  const options = createDiscordClientOptions();

  assert.deepEqual(options.intents, [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildVoiceStates
  ]);
});
