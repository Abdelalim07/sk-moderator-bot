import { GatewayIntentBits, Partials } from 'discord.js';

export function createDiscordClientOptions() {
  return {
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildPresences,
      GatewayIntentBits.GuildVoiceStates
    ],
    partials: [Partials.User, Partials.Message, Partials.Channel]
  };
}
