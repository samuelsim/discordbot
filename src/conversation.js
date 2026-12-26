'use strict';

const IMAGE_COMMAND = /\$(?:dall-e|image)\$/i;
const THINKING = [
  'Kirara is pondering hard...',
  'Kirara is contemplating deeply...',
  'Kirara is in deep thought...',
  'Kirara looks lost in thought...',
  'Kirara puts on her thinking cap...',
  'Kirara is performing mental gymnastics...',
];
const FAILURE = 'Sorry, I couldn’t finish that request. Please try again later, nya~';
const HELP = 'Mention me with a question or a picture, or use $image$ followed by a description, nya~';
const LIMIT = 'I’ve reached my daily request limit. Please try again tomorrow, nya~';
const STATUS_MESSAGES = new Set([...THINKING, FAILURE, HELP, LIMIT]);

function isRequest(message, botId, config) {
  return Boolean(message.guildId && !message.author.bot && !message.webhookId &&
    !message.system && config.channels.has(message.channelId) &&
    (!config.users || config.users.has(message.author.id)) && message.mentions.users.has(botId));
}

function readRequest(message, botId) {
  const text = message.content.replaceAll('<@' + botId + '>', '')
    .replaceAll('<@!' + botId + '>', '').trim();
  if (IMAGE_COMMAND.test(text)) {
    return { imagePrompt: text.replace(IMAGE_COMMAND, '').trim() };
  }
  const image = message.attachments.find(file =>
    /^image\/(png|jpeg|webp)$/i.test(file.contentType) && file.url.startsWith('https://'));
  return { text, imageUrl: image?.url };
}

function userTurn(username, { text, imageUrl }, speakers = []) {
  const content = [];
  if (speakers.length) {
    content.push({ type: 'input_text', text: 'Recent speakers, oldest first: ' + speakers.join(', ') });
  }
  content.push({ type: 'input_text', text: username + ': ' + (text || 'What is in this image?') });
  if (imageUrl) content.push({ type: 'input_image', image_url: imageUrl, detail: 'auto' });
  return { role: 'user', content };
}

function conversation(history, message, request, botId, config, speakers) {
  const input = [];
  for (const previous of [...history.values()].reverse()) {
    if (previous.author.id === botId) {
      if (previous.content && !STATUS_MESSAGES.has(previous.content)) {
        input.push({ role: 'assistant', content: previous.content });
      }
    } else if (isRequest(previous, botId, config)) {
      const turn = readRequest(previous, botId);
      if (turn.text || turn.imageUrl) input.push(userTurn(previous.author.username, turn));
    }
  }
  input.push(userTurn(message.author.username, request, speakers));
  return input;
}

module.exports = { THINKING, FAILURE, HELP, LIMIT, isRequest, readRequest, conversation };
