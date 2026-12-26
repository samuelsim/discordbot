'use strict';

const { THINKING, HELP, isRequest, readRequest, conversation } = require('./conversation');
const { FAILURE, limitNotice, reportError } = require('./errors');

function splitReply(text) {
  const parts = [];
  while (text.length > 2000) {
    let end = text.lastIndexOf('\n', 1999) + 1;
    if (end < 1000) end = text.lastIndexOf(' ', 1999) + 1;
    if (end < 1000) end = /[\uD800-\uDBFF]/.test(text[1999]) ? 1999 : 2000;
    // Keep clickable source links intact across Discord's 2,000-character boundary.
    for (const link of text.matchAll(/\[[^\]\n]{1,256}\]\(<?https?:\/\/[^\s)]+\)/g)) {
      if (link.index >= end) break;
      if (link.index + link[0].length > end) end = link.index;
    }
    if (!end) return []; // An oversized link needs the Markdown attachment.
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  if (text) parts.push(text);
  return parts;
}

async function deliver(pending, { text = '', images = [] }) {
  const files = images.map((attachment, i) => ({ attachment, name: 'kirara-' + (i + 1) + '.png' }));
  const parts = text.length <= 8000 ? splitReply(text) : [];
  if (text && (!parts.length || parts.length > 4)) {
    files.push({ attachment: Buffer.from(text), name: 'kirara.md' });
    parts.length = 0;
  }
  const [first, ...rest] = parts;
  const payload = { content: first || null };
  if (files.length) payload.files = files;
  await pending.edit(payload);
  return rest;
}

function createHandler(config, generate) {
  const speakers = new Map();
  const busy = new Set();

  return async function handle(message) {
    const botId = message.client.user.id;
    const { channelId, author } = message;
    if (!isRequest(message, botId, config) || busy.has(author.id)) return;

    const request = readRequest(message, botId);
    if (!request.text && !request.imageUrl) {
      return message.reply({ content: HELP });
    }

    busy.add(author.id);
    let pending;
    try {
      pending = await message.reply({ content: THINKING[Math.floor(Math.random() * THINKING.length)] });
      const history = await message.channel.messages.fetch({ before: message.id, limit: 10 });
      const input = conversation(history, message, request, botId, config, speakers.get(channelId) ?? []);
      const result = await generate({ userId: author.id, input });
      const rest = await deliver(pending, result);
      pending = null; // Don't overwrite a successful first chunk if a later delivery fails.
      for (const part of rest) {
        if (part.trim()) await message.reply({ content: part });
      }
      console.log(new Date().toISOString(), result.images ? 'Image sent.' : 'Chat reply sent.');
      const recent = speakers.get(channelId) ?? [];
      speakers.set(channelId, [...recent, author.username].slice(-50));
    } catch (error) {
      reportError('Request failed', error);
      if (pending) await pending.edit({ content: limitNotice(error) ?? FAILURE });
    } finally {
      busy.delete(author.id);
    }
  };
}

module.exports = { createHandler, splitReply };
