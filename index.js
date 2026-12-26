'use strict';

const { once } = require('node:events');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { Client, Events, GatewayIntentBits, PermissionFlagsBits, ApplicationFlags, Partials } = require('discord.js');
const { OpenAI } = require('openai');
const { ConfigError, loadConfig } = require('./src/config');
const { availableModels, createAssistant, summarize } = require('./src/openai');
const { createHandler } = require('./src/bot');
const { ChannelMemory } = require('./src/memory');
const { limitNotice, reportError } = require('./src/errors');

async function checkChannels(bot, channels) {
  let usable = 0;
  for (const [i, id] of [...channels].entries()) {
    const label = 'CHANNEL_IDS entry ' + (i + 1);
    try {
      const channel = await bot.channels.fetch(id);
      if (!channel?.guild || !channel.isSendable()) {
        console.warn(label + ' is not a server chat channel.');
        continue;
      }
      const permissions = channel.permissionsFor(bot.user);
      const send = channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages';
      const missing = ['ViewChannel', send, 'ReadMessageHistory', 'AttachFiles']
        .filter(name => !permissions?.has(PermissionFlagsBits[name]));
      if (missing.length) console.warn(label + ' needs ' + missing.join(', ') + '.');
      if (missing.every(name => name === 'AttachFiles')) usable++;
    } catch (error) {
      reportError('Unable to read ' + label, error);
    }
  }
  console.log('Usable chat channels: ' + usable + '/' + channels.size);
  if (!usable) throw new ConfigError('Check CHANNEL_IDS and the bot’s Discord server permissions.');
  return usable;
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const config = loadConfig(__dirname);
  const openai = new OpenAI({ apiKey: config.apiKey, maxRetries: 0 });
  let models;
  try {
    models = await availableModels(openai);
    if (!models.chat) throw new ConfigError('OpenAI project needs access to GPT-6.3 Astra or newer.');
    console.log('Chat model: ' + models.chat + ' (max reasoning)');
    if (models.image) console.log('Image model: ' + models.image + ' (max quality)');
    else console.warn('Images unavailable. Check access to GPT-Image-2.6 Sunburst or newer.');
  } catch (error) {
    if (!limitNotice(error)) throw error;
    // Keep local memory commands and clear quota notices available during a limit.
    reportError('Model check unavailable. ' + limitNotice(error), error);
  }

  // Discord includes message content for direct mentions and the bot's own messages.
  const bot = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    partials: [Partials.Message],
    allowedMentions: { parse: [], repliedUser: false },
  });
  bot.on(Events.Error, error => reportError('Discord error', error));
  bot.on(Events.ShardError, error => reportError('Discord gateway error', error));
  bot.on(Events.ShardDisconnect, event => console.warn(new Date().toISOString(), 'Discord disconnected', event.code));
  bot.on(Events.ShardResume, () => console.log(new Date().toISOString(), 'Discord connection resumed.'));

  try {
    await Promise.all([
      once(bot, Events.ClientReady, { signal: AbortSignal.timeout(60_000) }),
      bot.login(config.token),
    ]);
    const usable = await checkChannels(bot, config.channels);
    // REST message access is determined by the application flags. We don't
    // subscribe to a feed of ordinary message content through the Gateway.
    config.channelContext = bot.application.flags.any(
      ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited);
    console.log('On-demand channel context: ' + (config.channelContext ? 'available' : 'disabled'));
    if (checkOnly) {
      if (usable < config.channels.size || !models?.image) process.exitCode = 1;
      console.log('Connection check finished. No messages or generations sent.');
      await bot.destroy();
      return;
    }

    const runtime = join(__dirname, '.runtime');
    mkdirSync(runtime, { recursive: true });
    const memory = new ChannelMemory(join(runtime, 'memory.sqlite'), turns => summarize(openai, turns));
    const handle = createHandler(config, createAssistant(openai, config.prompt), memory);
    bot.on(Events.MessageDelete, handle.remove);
    bot.on(Events.MessageBulkDelete, messages => messages.forEach(handle.remove));
    bot.on(Events.MessageUpdate, (before, after) => {
      if (after.author?.id !== bot.user.id && after.editedTimestamp && before.content !== after.content) {
        handle.remove(after);
      }
    });
    bot.on(Events.MessageCreate, message => {
      handle(message).catch(error => reportError('Discord reply failed', error));
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        memory.close();
        bot.destroy().catch(error => reportError('Shutdown failed', error));
      });
    }
    console.log('Kirara is online and listening for mentions.');
  } catch (error) {
    await bot.destroy();
    throw error;
  }
}

main().catch(error => {
  if (error instanceof ConfigError) console.error(error.message);
  else reportError('Startup failed. Check the OpenAI and Discord credentials and connectivity.', error);
  process.exitCode = 1;
});
