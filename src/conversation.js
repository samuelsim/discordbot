'use strict';

const THINKING = [
  'Kirara is pondering hard...',
  'Kirara is contemplating deeply...',
  'Kirara is in deep thought...',
  'Kirara looks lost in thought...',
  'Kirara puts on her thinking cap...',
  'Kirara is performing mental gymnastics...',
];
const HELP = 'Mention me with a question, attach a picture, or ask me to draw something. I remember up to 30 days. Ask me $memory$ for details, nya~';
const MEMORY = 'I remember our conversations in this channel for up to 30 days, nya~ Older exchanges become short notes. Other people here can ask about them. Mention me with $forget$ to erase your exchanges here. This leaves the original Discord messages in place.';
const FORGOTTEN = 'I’ve forgotten your saved exchanges in this channel. The messages on Discord are still there, nya~';

function isRequest(message, botId, config) {
  return Boolean(message.guildId && !message.author.bot && !message.webhookId &&
    !message.system && config.channels.has(message.channelId) &&
    (!config.users || config.users.has(message.author.id)) && message.mentions.users.has(botId));
}

function plainText(message, botId) {
  return message.content.replace(/<@!?(\d+)>/g, (_, id) => {
    if (id === botId) return '';
    return '@' + (message.mentions.users.get(id)?.username || 'user');
  }).trim();
}

function readRequest(message, botId) {
  const text = plainText(message, botId);
  const image = message.attachments.find(file =>
    /^image\/(png|jpeg|webp)$/i.test(file.contentType) && file.url.startsWith('https://'));
  return { text, imageUrl: image?.url };
}

function conversation(history, message, request) {
  // Request-local labels keep namesakes distinct without sending account IDs.
  const input = [];
  const participants = new Map();
  const turns = new Map();
  function speaker(userId, username) {
    if (!participants.has(userId)) participants.set(userId, participants.size + 1);
    return username + ' (U' + participants.get(userId) + ')';
  }
  function label(id, parentId) {
    const number = input.length + 1;
    const parent = turns.get(parentId);
    if (id) turns.set(id, number);
    return parent ? '[#' + number + ' replying to #' + parent + ']' : '[#' + number + ']';
  }

  for (const row of history) {
    const user = speaker(row.userId, row.username);
    const date = new Date(row.created).toISOString().slice(0, 10);
    const prefix = label(row.questionId, row.parentId) + ' ' + date + ' ' + user;
    if (row.answer === null) {
      if (row.answerId) turns.set(row.answerId, input.length + 1);
      input.push({ role: 'user', content: prefix + ' [condensed note]: ' + row.question });
    } else {
      input.push({ role: 'user', content: prefix + ': ' + row.question });
      input.push({ role: 'assistant', content: label(row.answerId, row.questionId) + ' ' + row.answer });
    }
  }
  const parent = message.reference?.messageId;
  const outside = parent && !turns.has(parent) ? ' [reply to a channel message]' : '';
  const prefix = label(message.id, parent) + ' ' + speaker(message.author.id, message.author.username);
  const content = [{ type: 'input_text', text: prefix + outside + ': ' + (request.text || 'What is in this image?') }];
  if (request.imageUrl) content.push({ type: 'input_image', image_url: request.imageUrl, detail: 'auto' });
  input.push({ role: 'user', content });
  return input;
}

module.exports = { THINKING, HELP, MEMORY, FORGOTTEN, isRequest, readRequest, conversation };
