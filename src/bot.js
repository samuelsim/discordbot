'use strict';

const { THINKING, FAILURE, HELP, LIMIT, isRequest, readRequest, conversation } = require('./conversation');
const { ModelUnavailable } = require('./openai');

function reportError(stage, error) {
  // SDK error messages can contain keys, signed URLs or request bodies.
  const codes = ['TokenInvalid', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'invalid_api_key',
    'insufficient_quota', 'credit_balance_exhausted', 'model_not_found', 'rate_limit_exceeded', 'invalid_image_url'];
  const info = [];
  if (Number.isInteger(error.status)) info.push('HTTP ' + error.status);
  if (codes.includes(error.code) || Number.isInteger(error.code)) info.push(error.code);
  if (error instanceof ModelUnavailable) info.push(error.message);
  console.error([new Date().toISOString(), stage, ...info].join(' '));
}

function splitReply(text) {
  const parts = [];
  while (text.length > 2000) {
    let end = text.lastIndexOf('\n', 1999) + 1;
    if (end < 1000) end = text.lastIndexOf(' ', 1999) + 1;
    if (end < 1000) end = /[\uD800-\uDBFF]/.test(text[1999]) ? 1999 : 2000;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  if (text) parts.push(text);
  return parts;
}

async function deliver(pending, { text, image }) {
  const parts = !image && text.length <= 8000 ? splitReply(text) : [];
  if (!parts.length || parts.length > 4) {
    const file = image
      ? { attachment: image, name: 'kirara.png' }
      : { attachment: Buffer.from(text), name: 'kirara.md' };
    await pending.edit({ content: null, files: [file] });
    return [];
  }
  const [first, ...rest] = parts;
  await pending.edit({ content: first });
  return rest;
}

function createHandler(config, generate) {
  const speakers = new Map();
  const busy = new Set();
  let day;
  let count = 0;

  return async function handle(message) {
    const botId = message.client.user.id;
    const { channelId, author } = message;
    if (!isRequest(message, botId, config) || busy.has(author.id)) return;

    const request = readRequest(message, botId);
    if (!request.text && !request.imageUrl && !request.imagePrompt) {
      return message.reply({ content: HELP });
    }
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      count = 0;
    }
    if (count >= config.dailyLimit) return message.reply({ content: LIMIT });

    busy.add(author.id);
    count++;
    let pending;
    try {
      pending = await message.reply({ content: THINKING[Math.floor(Math.random() * THINKING.length)] });
      let input;
      if (!request.imagePrompt) {
        const history = await message.channel.messages.fetch({ before: message.id, limit: 10 });
        const recent = speakers.get(channelId) ?? [];
        input = conversation(history, message, request, botId, config, recent);
      }
      const result = await generate({ userId: author.id, input, imagePrompt: request.imagePrompt });
      const rest = await deliver(pending, result);
      pending = null; // Don't overwrite a successful first chunk if a later delivery fails.
      for (const part of rest) {
        if (part.trim()) await message.reply({ content: part });
      }
      console.log(new Date().toISOString(), result.image ? 'Image sent.' : 'Chat reply sent.');
      if (!request.imagePrompt) {
        const recent = speakers.get(channelId) ?? [];
        speakers.set(channelId, [...recent, author.username].slice(-50));
      }
    } catch (error) {
      reportError('Request failed', error);
      if (pending) await pending.edit({ content: FAILURE });
    } finally {
      busy.delete(author.id);
    }
  };
}

module.exports = { createHandler, reportError, splitReply };
