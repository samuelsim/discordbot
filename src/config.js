'use strict';

const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');

class ConfigError extends Error {}

function parseIds(value, name) {
  // Accept the old [ '123...', '456...' ] format without converting snowflakes to numbers.
  const list = value.trim().replace(/^\[(.*)\]$/, '$1');
  const ids = list.split(',').map(id => id.trim().replace(/^(['"])(\d+)\1$/, '$2'));
  if (ids.some(id => !/^\d{17,20}$/.test(id))) {
    throw new ConfigError(name + ' must contain comma-separated Discord IDs.');
  }
  return new Set(ids);
}

function telegramIds(value, groups) {
  const ids = value.split(',').map(id => id.trim());
  const pattern = groups ? /^-[1-9]\d*$/ : /^[1-9]\d*$/;
  if (ids.some(id => !pattern.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new ConfigError(groups ? 'Specify negative numeric TELEGRAM_CHAT_IDS.' : 'Specify numeric TELEGRAM_USER_IDS.');
  }
  return new Set(ids);
}

function parseConfig(env) {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new ConfigError('Set OPENAI_API_KEY.');
  const token = env.DISCORD_TOKEN?.trim() || env.TOKEN?.trim();
  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const config = { apiKey };
  if (token || env.CHANNEL_IDS?.trim() || !telegramToken) {
    if (!token || !env.CHANNEL_IDS?.trim()) throw new ConfigError('Set TOKEN and CHANNEL_IDS for Discord.');
    config.discord = {
      token, channels: parseIds(env.CHANNEL_IDS, 'CHANNEL_IDS'),
      users: env.ALLOWED_USER_IDS?.trim() ? parseIds(env.ALLOWED_USER_IDS, 'ALLOWED_USER_IDS') : null,
    };
  }
  if (telegramToken) {
    const storageKey = env.TELEGRAM_STORAGE_KEY?.trim();
    if (!/^\d+:[\w-]+$/.test(telegramToken) || !env.TELEGRAM_CHAT_IDS?.trim() ||
        !storageKey || Buffer.from(storageKey, 'base64').length !== 32 ||
        Buffer.from(storageKey, 'base64').toString('base64') !== storageKey) {
      throw new ConfigError('Check TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_IDS and TELEGRAM_STORAGE_KEY.');
    }
    config.telegram = {
      token: telegramToken, storageKey, channels: telegramIds(env.TELEGRAM_CHAT_IDS, true),
      users: env.TELEGRAM_USER_IDS?.trim() ? telegramIds(env.TELEGRAM_USER_IDS, false) : null,
    };
  }
  return config;
}

function loadConfig(root) {
  const file = join(root, '.env');
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  const config = parseConfig({ ...local, ...process.env });
  const prompt = readFileSync(join(root, 'initialization-prompt.txt'), 'utf8').trim();
  if (!prompt) throw new ConfigError('initialization-prompt.txt is empty.');
  return { ...config, prompt };
}

module.exports = { ConfigError, parseConfig, loadConfig };
