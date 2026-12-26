'use strict';

const { PermissionFlagsBits } = require('discord.js');
const { THINKING, HELP, isRequest, readRequest, conversation, readChannelContext } = require('./conversation');
const { FAILURE, limitNotice, reportError } = require('./errors');
const { createMemoryControls } = require('./memory-controls');
const { withProgress } = require('./progress');

const CANCEL_REQUEST = /^(?:please\s+)?(?:cancel (?:this|my|the) request|stop (?:generating|working on (?:this|it)))[.!]?$/i;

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
  const controls = createMemoryControls(memory, active);

  async function handle(message) {
    const botId = message.client.user.id;
    const { author } = message;
    if (!isRequest(message, botId, config)) return;
    const request = readRequest(message, botId);
    const canRead = () => message.member?.permissionsIn(message.channel).has(PermissionFlagsBits.ReadMessageHistory);
    const local = controls.request(message, request.text, canRead);
    if (local) {
      const reply = await message.reply({ content: local.text });
      local.sent?.(reply.id);
      return;
    }
    if (CANCEL_REQUEST.test(request.text)) {
      const job = active.get(author.id);
      if (job?.channelId === message.channelId && !job.delivering) {
        job.cancel();
        return;
      }
      return message.reply({ content: 'I don’t have a pending request from you here, nya~' });
    }
    if (active.has(author.id)) return;
    if (!request.text && !request.imageUrl) return message.reply({ content: HELP });

    const controller = new AbortController();
    const { signal } = controller;
    const current = {
      questionId: message.id, channelId: message.channelId, signal,
      cancel: () => controller.abort(),
    };
    active.set(author.id, current);
    let pending;
    try {
      pending = await message.reply({ content: THINKING[Math.floor(Math.random() * THINKING.length)] });
      current.answerId = pending.id;
      const history = canRead() ? memory.recall(message, request.text, config.users) : [];
      current.historyIds = history.map(row => row.questionId);
      const args = { userId: author.id, input: conversation(history, message, request) };
      if (canRead() && config.channelContext) {
        args.readChannel = async () => {
          if (signal.aborted || !canRead()) throw new Error('Channel context unavailable');
          const context = await readChannelContext(message, config);
          if (signal.aborted || !canRead()) throw new Error('Channel context unavailable');
          return context;
        };
      }
      const result = await withProgress(pending, current, generate, args);
      signal.throwIfAborted();
      current.delivering = true;
      if (result.memoryRequest) {
        const reply = controls.request(message, request.text, canRead, result.memoryRequest);
        await pending.edit({ content: reply.text });
        reply.sent?.(pending.id);
        return;
      }
      const rest = await deliver(pending, result);
      pending = null;
      for (const part of rest) {
        if (part.trim() && !signal.aborted) await message.reply({ content: part });
      }
      console.log(new Date().toISOString(), result.images ? 'Image sent.' : 'Chat reply sent.');
      if (!result.usedChannel && !signal.aborted) {
        const question = request.imageUrl ? request.text + ' [image attached]' : request.text;
        const answer = result.images ? '[Image generated] ' + (result.text || '') : result.text;
        memory.save(message, current.answerId, question, answer)
          .catch(error => reportError('Could not save exchange', error));
      }
    } catch (error) {
      if (!signal.aborted) reportError('Request failed', error);
      if (pending && !current.deleted) {
        await pending.edit({ content: signal.aborted ? 'Request cancelled.' : limitNotice(error) ?? FAILURE });
      }
    } finally {
      active.delete(author.id);
    }
  }

  handle.remove = message => {
    if (!config.channels.has(message.channelId)) return;
    controls.remove(message);
    for (const current of active.values()) {
      if (current.questionId === message.id) current.cancel();
      if (current.answerId === message.id) {
        current.deleted = true;
        current.cancel();
      }
    }
    try { memory.remove(message); }
    catch (error) { reportError('Memory deletion failed', error); }
  };
  handle.edited = (before, after) => {
    if (!after.editedTimestamp || before.content === after.content) return;
    if ((after.author?.id ?? before.author?.id) === after.client.user.id) return;
    // A partial gateway update for our own status may have no author.
    for (const current of active.values()) {
      if (current.answerId === after.id) return;
    }
    handle.remove(after);
  };
  return handle;
}

module.exports = { createHandler, splitReply };
