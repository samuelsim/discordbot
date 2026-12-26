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

function parseConfig(env) {
  const token = env.DISCORD_TOKEN?.trim() || env.TOKEN?.trim();
  const missing = ['OPENAI_API_KEY', 'CHANNEL_IDS'].filter(key => !env[key]?.trim());
  if (!token) missing.unshift('TOKEN');
  if (missing.length) {
    throw new ConfigError('Set ' + missing.join(' and ') + ' in .env or the host environment.');
  }
  const limit = env.DAILY_REQUEST_LIMIT?.trim();
  if (limit && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))) {
    throw new ConfigError('DAILY_REQUEST_LIMIT must be a positive integer or empty.');
  }

  return {
    token,
    apiKey: env.OPENAI_API_KEY.trim(),
    channels: parseIds(env.CHANNEL_IDS, 'CHANNEL_IDS'),
    users: env.ALLOWED_USER_IDS?.trim() ? parseIds(env.ALLOWED_USER_IDS, 'ALLOWED_USER_IDS') : null,
    dailyLimit: limit ? Number(limit) : Infinity,
  };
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
