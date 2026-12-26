'use strict';

const { PermissionFlagsBits } = require('discord.js');
const { THINKING, HELP, MEMORY, FORGOTTEN, isRequest, readRequest, conversation, readChannelContext } = require('./conversation');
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

function createHandler(config, generate, memory) {
  const active = new Map();

  async function handle(message) {
    const botId = message.client.user.id;
    const { author } = message;
    if (!isRequest(message, botId, config)) return;
    const request = readRequest(message, botId);
    const command = request.text.toLowerCase();
    if (command === '$memory$') return message.reply({ content: MEMORY });
    if (command === '$forget$') {
      const current = active.get(author.id);
      if (current?.channelId === message.channelId) current.cancelled = true;
      try {
        memory.forget(message);
      } catch (error) {
        reportError('Could not forget exchanges', error);
        return message.reply({ content: 'I couldn’t erase those exchanges. Please ask the bot owner for help.' });
      }
      return message.reply({ content: FORGOTTEN });
    }
    if (active.has(author.id)) return;
    if (!request.text && !request.imageUrl) return message.reply({ content: HELP });

    const current = { questionId: message.id, channelId: message.channelId };
    active.set(author.id, current);
    let pending;
    try {
      pending = await message.reply({ content: THINKING[Math.floor(Math.random() * THINKING.length)] });
      current.answerId = pending.id;
      const canRead = () => message.member?.permissionsIn(message.channel).has(PermissionFlagsBits.ReadMessageHistory);
      const history = canRead() ? memory.recall(message, request.text, config.users) : [];
      const args = { userId: author.id, input: conversation(history, message, request) };
      if (canRead() && config.channelContext) {
        args.readChannel = async () => {
          if (current.cancelled || !canRead()) throw new Error('Channel context unavailable');
          const context = await readChannelContext(message, config);
          if (current.cancelled || !canRead()) throw new Error('Channel context unavailable');
          return context;
        };
      }
      const result = current.cancelled ? null : await generate(args);
      if (current.cancelled) {
        if (!current.deleted) await pending.edit({ content: 'Request cancelled.' });
        return;
      }
      const rest = await deliver(pending, result);
      pending = null;
      for (const part of rest) {
        if (part.trim() && !current.cancelled) await message.reply({ content: part });
      }
      console.log(new Date().toISOString(), result.images ? 'Image sent.' : 'Chat reply sent.');
      if (!result.usedChannel && !current.cancelled) {
        const question = request.imageUrl ? request.text + ' [image attached]' : request.text;
        const answer = result.images ? '[Image generated] ' + (result.text || '') : result.text;
        memory.save(message, current.answerId, question, answer)
          .catch(error => reportError('Could not save exchange', error));
      }
    } catch (error) {
      if (!current.cancelled) reportError('Request failed', error);
      if (pending && !current.deleted) {
        await pending.edit({ content: current.cancelled ? 'Request cancelled.' : limitNotice(error) ?? FAILURE });
      }
    } finally {
      active.delete(author.id);
    }
  }

  handle.remove = message => {
    if (!config.channels.has(message.channelId)) return;
    for (const current of active.values()) {
      if (current.questionId === message.id) current.cancelled = true;
      if (current.answerId === message.id) {
        current.cancelled = true;
        current.deleted = true;
      }
    }
    try { memory.remove(message); }
    catch (error) { reportError('Memory deletion failed', error); }
  };
  return handle;
}

module.exports = { createHandler, splitReply };
