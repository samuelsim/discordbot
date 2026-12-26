'use strict';

const THINKING = [
  'Kirara is pondering hard...',
  'Kirara is contemplating deeply...',
  'Kirara is in deep thought...',
  'Kirara looks lost in thought...',
  'Kirara puts on her thinking cap...',
  'Kirara is performing mental gymnastics...',
];
const HELP = [
  '🐾 Ask me a question, attach a photo or ask me to draw a picture, nya~',
  '• “Catch me up” for recent decisions and open questions.',
  '• “Remember that I prefer tea” or “What do you remember about me?”',
  '• “Forget what I told you about tea” to review a deletion.',
  '• “Show us our Group Wrapped” for local chat stats.',
  '• “Start a number game” to play together.',
  '• “Cancel this request” to stop my current reply.',
].join('\n');
const RETENTION_NOTICE = 'I remember our exchanges here for up to 30 days. Other people in this chat can ask about them.';

function help({ plans, reminders, participation } = {}) {
  return [
    HELP,
    plans && '• “Start a plan for Friday dinner” then “count me in” or “mark me as maybe”.',
    reminders && '• “Remind me in 2 hours to book a table” for a public reminder here.',
    participation && '• “Proactive status” to check optional participation. A moderator can say “enable proactive replies”.',
    RETENTION_NOTICE,
  ].filter(Boolean).join('\n');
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

module.exports = { THINKING, help, conversation };
