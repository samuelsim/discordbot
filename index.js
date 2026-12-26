'use strict';

const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { createTelegram } = require('./src/adapters/telegram');
const { TelegramState } = require('./src/telegram-state');
const { createDiscord } = require('./src/adapters/discord');
const { OpenAI } = require('openai');
const { ConfigError, loadConfig } = require('./src/config');
const { availableModels, createAssistant, createParticipant, summarize } = require('./src/openai');
const { createKirara } = require('./src/core');
const { createParticipation } = require('./src/participation');
const { Reminders } = require('./src/reminders');
const { GroupPlans } = require('./src/plans');
const { ChannelMemory } = require('./src/memory');
const { limitNotice, reportError } = require('./src/errors');
const { UsageLedger } = require('./src/usage');

async function main() {
  const runtime = join(__dirname, '.runtime');
  const usagePath = join(runtime, 'usage.sqlite');
  if (process.argv.includes('--usage')) {
    mkdirSync(runtime, { recursive: true });
    const usage = new UsageLedger(usagePath);
    try { console.log(usage.report()); }
    finally { usage.close(); }
    return;
  }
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

  const services = [];
  let usage;
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    for (const service of services) service.handle?.stop();
    await Promise.allSettled(services.map(async service => service.adapter.stop()));
    for (const { plans, memory, state } of services) {
      plans?.close();
      memory?.close();
      state?.close();
    }
    usage?.close();
  }

  try {
    if (!checkOnly) {
      mkdirSync(runtime, { recursive: true });
      try { usage = new UsageLedger(usagePath); }
      catch (error) { reportError('Local usage reporting unavailable', error); }
    }
    if (config.discord) {
      services.push({ settings: config.discord, adapter: createDiscord(config.discord) });
    }
    if (config.telegram) {
      const state = checkOnly ? null : new TelegramState(join(runtime, 'telegram.sqlite.enc'), config.telegram.storageKey);
      services.push({ settings: config.telegram, state, adapter: createTelegram(config.telegram, { consent: state }) });
    }
    for (const { adapter, settings } of services) {
      const { channels } = await adapter.check();
      if (settings === config.telegram) console.log('Usable Telegram groups: ' + channels + '/' + settings.channels.size);
      if (checkOnly && (channels < settings.channels.size || !models?.image)) process.exitCode = 1;
    }
    if (checkOnly) {
      await shutdown();
      console.log('Connection check finished. No messages or generations sent.');
      return;
    }

    const generate = createAssistant(openai, config.prompt, usage);
    for (const service of services) {
      const { adapter, state } = service;
      const flush = state && (() => state.flush());
      const storage = state?.db ?? join(runtime, 'memory.sqlite');
      service.memory = new ChannelMemory(storage, turns => summarize(openai, turns, usage), Date.now, flush);
      service.plans = new GroupPlans(service.memory.db, Date.now, flush);
      state?.flush();
      service.handle = createKirara({
        reminders: adapter.sendReminder ? new Reminders(service.memory.db, adapter.sendReminder) : undefined,
        participation: service.settings.channelContext
          ? createParticipation({ decide: createParticipant(openai, config.prompt, usage) }) : undefined,
        generate, memory: service.memory, plans: service.plans, allowedUsers: adapter.allowedUsers,
      });
    }
    for (const { adapter, handle } of services) adapter.start(handle);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => shutdown().catch(error => reportError('Shutdown failed', error)));
    }
    console.log('Kirara is online and listening for mentions.');
  } catch (error) {
    await shutdown();
    throw error;
  }
}

main().catch(error => {
  if (error instanceof ConfigError) console.error(error.message);
  else reportError('Startup failed. Check the configured accounts and connectivity.', error);
  process.exitCode = 1;
});
