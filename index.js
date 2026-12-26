'use strict';

const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { createDiscord } = require('./src/adapters/discord');
const { OpenAI } = require('openai');
const { ConfigError, loadConfig } = require('./src/config');
const { availableModels, createAssistant, summarize } = require('./src/openai');
const { createKirara } = require('./src/core');
const { ChannelMemory } = require('./src/memory');
const { limitNotice, reportError } = require('./src/errors');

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

  const adapter = createDiscord(config);
  try {
    const { channels: usable } = await adapter.check();
    if (checkOnly) {
      if (usable < config.channels.size || !models?.image) process.exitCode = 1;
      console.log('Connection check finished. No messages or generations sent.');
      await adapter.stop();
      return;
    }

    const runtime = join(__dirname, '.runtime');
    mkdirSync(runtime, { recursive: true });
    const memory = new ChannelMemory(join(runtime, 'memory.sqlite'), turns => summarize(openai, turns));
    const handle = createKirara({
      generate: createAssistant(openai, config.prompt), memory, allowedUsers: adapter.allowedUsers,
    });
    adapter.start(handle);
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        handle.stop();
        memory.close();
        adapter.stop().catch(error => reportError('Shutdown failed', error));
      });
    }
    console.log('Kirara is online and listening for mentions.');
  } catch (error) {
    await adapter.stop();
    throw error;
  }
}

main().catch(error => {
  if (error instanceof ConfigError) console.error(error.message);
  else reportError('Startup failed. Check the OpenAI and Discord credentials and connectivity.', error);
  process.exitCode = 1;
});
