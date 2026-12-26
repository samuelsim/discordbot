'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { reportError } = require('../errors');

const API = 'https://api.telegram.org';
const PHOTO_LIMIT = 10 * 1024 * 1024;
const isGroup = chat => chat?.type === 'group' || chat?.type === 'supergroup';
const topic = msg => msg.is_topic_message || msg.chat.is_forum ? msg.message_thread_id || 0 : 0;

function addressed(msg, bot) {
  const text = msg.text ?? msg.caption ?? '';
  const command = text.match(/^\/(\w+)@(\w+)(?:\s|$)/);
  if (command) {
    if (command[2].toLowerCase() !== bot.username.toLowerCase()) return null;
    const action = command[1].toLowerCase();
    const content = text.slice(command[0].length).trim();
    if (action === 'ask' || (!content && ['consent', 'privacy', 'revoke'].includes(action))) {
      return { action, content };
    }
    return null;
  }
  const reply = msg.reply_to_message?.from?.id === bot.id;
  const entities = msg.entities ?? msg.caption_entities ?? [];
  let cleaned = text;
  let mentioned = false;
  for (const { type, offset, length } of entities.toReversed()) {
    if (type !== 'mention' || text.slice(offset, offset + length).toLowerCase() !== '@' + bot.username.toLowerCase()) continue;
    cleaned = cleaned.slice(0, offset) + cleaned.slice(offset + length);
    mentioned = true;
  }
  return mentioned || reply ? { action: 'ask', content: cleaned.trim() } : null;
}

// Convert inline source links to Telegram's native, UTF-16 indexed entities.
// Keep model output in plain text rather than interpreting arbitrary markup.
function formatted(text) {
  if (text.startsWith('**') && text.includes(' elapsed`')) {
    text = text.replace(/^\*\*(.+?)\*\*/, '$1').replaceAll('`', '').replaceAll('\n-# ', '\n');
  }
  const entities = [];
  let removed = 0;
  text = text.replace(/\[([^\]\n]{1,256})\]\(<(https?:\/\/[^\s<>]+)>\)/g, (all, label, url, offset) => {
    entities.push({ type: 'text_link', offset: offset - removed, length: label.length, url });
    removed += all.length - label.length;
    return label;
  });
  return { text, entities };
}

function privacy(bot, granted) {
  const name = '@' + bot.username;
  return [
    granted ? 'You’ve opted in here.' : 'You haven’t opted in here.',
    'When you ask me, your name, request, attached photo and relevant context go to OpenAI. I can search the public web.',
    'I keep encrypted text exchanges and notes on the bot owner’s PC for up to 30 days. Others in this group topic can ask about them. I don’t read ordinary chat or store photos.',
    'If you make plans, I keep the shared plan and named RSVPs for up to 30 days. Withdrawing clears your RSVP or closes the plan you own.',
    'I keep your opt-in linked to your account here until you revoke it. Telegram keeps its own messages.',
    granted ? '' : 'To agree, send /consent' + name + ' within five minutes, then repeat your request.',
    'To withdraw and erase your saved exchanges here, send /revoke' + name + '.',
  ].filter(Boolean).join(' ');
}

function createTelegram(config, { fetch = globalThis.fetch, consent } = {}) {
  const { token, channels, users } = config;
  if (!/^\d+:[\w-]+$/.test(token) || !channels?.size || [...channels].some(id => !/^-[1-9]\d*$/.test(id))) {
    throw new Error('Telegram requires a bot token and an explicit list of numeric group IDs.');
  }
  const controller = new AbortController();
  const { signal } = controller;
  let bot;
  let polling;
  const notices = new Map();
  const downloading = new Map();
  const userId = id => 'telegram:' + bot.id + ':' + id;

  // Never propagate a fetch error, response body or URL containing the token.
  async function request(method, body = {}) {
    const form = body instanceof FormData;
    let result;
    try {
      const response = await fetch(API + '/bot' + token + '/' + method, {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
        headers: form ? {} : { 'Content-Type': 'application/json' },
        body: form ? body : JSON.stringify(body),
      });
      result = await response.json();
    } catch {
      throw new Error('Telegram ' + method + ' failed.');
    }
    if (result?.ok !== true) {
      const error = new Error('Telegram ' + method + ' rejected the request.');
      error.status = Number(result?.error_code);
      error.retryAfter = Number(result?.parameters?.retry_after);
      error.gone = error.status === 400 && /(?:message to edit|chat) not found/i.test(result.description);
      throw error;
    }
    return result.result;
  }

  async function check() {
    const account = await request('getMe');
    if (!account?.is_bot || !Number.isSafeInteger(account.id) || !account.username) throw new Error('Invalid Telegram bot.');
    if ((await request('getWebhookInfo')).url) throw new Error('Telegram webhook already configured. Polling disabled.');
    for (const chat_id of channels) {
      const chat = await request('getChat', { chat_id });
      if (!isGroup(chat) || String(chat.id) !== chat_id) throw new Error('Telegram chat must be a configured group.');
      const member = await request('getChatMember', { chat_id, user_id: account.id });
      const rights = member.status === 'restricted' ? member : chat.permissions;
      if (member.status !== 'administrator' && (!(member.status === 'member' || member.is_member) ||
          rights?.can_send_messages === false || rights?.can_send_documents === false)) {
        throw new Error('Kirara needs permission to send text and documents in the Telegram group.');
      }
    }
    bot = account;
    return { botId: String(bot.id), username: bot.username, channels: channels.size };
  }

  async function download(photo) {
    if (photo.file_size > PHOTO_LIMIT) throw new Error('Oversized photo.');
    const file = await request('getFile', { file_id: photo.file_id });
    if (file.file_size > PHOTO_LIMIT || !/^(?:[\w-]+\/)*[\w-]+\.(?:jpe?g|png)$/i.test(file.file_path)) {
      throw new Error('Unsupported photo.');
    }
    const response = await fetch(API + '/file/bot' + token + '/' + file.file_path, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok || Number(response.headers.get('content-length')) > PHOTO_LIMIT) throw new Error('Photo unavailable.');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > PHOTO_LIMIT) throw new Error('Oversized photo.');
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    const signature = data.subarray(0, 8).toString('hex');
    const type = signature.startsWith('ffd8ff') ? 'jpeg' : signature === '89504e470d0a1a0a' ? 'png' : null;
    if (!type) throw new Error('Unsupported photo.');
    return 'data:image/' + type + ';base64,' + data.toString('base64');
  }

  function normalize(raw, roomId) {
    const chat_id = raw.chat.id;
    const destination = { chat_id, reply_parameters: { message_id: raw.message_id } };
    if (topic(raw)) destination.message_thread_id = topic(raw);
    const id = n => roomId + ':' + n;
    async function deliver({ content = '', files = [] }, message_id) {
      const editing = message_id != null;
      const target = editing ? { chat_id, message_id } : destination;
      const { text, entities } = formatted(content || '');
      let sent;
      if (!files.length || text.length > 1024) {
        sent = await request(editing ? 'editMessageText' : 'sendMessage',
          { ...target, text, entities, link_preview_options: { is_disabled: true } });
      }
      for (const { attachment, name } of files) {
        // Upload as documents to preserve the original resolution and transparency.
        const form = new FormData();
        const edit = editing && !sent;
        for (const [key, value] of Object.entries(edit ? target : destination)) form.set(key, JSON.stringify(value));
        const caption = sent ? '' : text;
        if (edit) {
          form.set('media', JSON.stringify({ type: 'document', media: 'attach://document', caption, caption_entities: entities }));
        } else if (caption) {
          form.set('caption', caption);
          form.set('caption_entities', JSON.stringify(entities));
        }
        form.set('document', new Blob([attachment]), name);
        const uploaded = await request(edit ? 'editMessageMedia' : 'sendDocument', form);
        sent ??= uploaded;
      }
      return sent;
    }
    return {
      platform: 'telegram', roomId, channelId: roomId, id: id(raw.message_id),
      author: { id: userId(raw.from.id), username: (raw.from.username || raw.from.first_name || 'Member').replaceAll(token, '[redacted]') },
      createdTimestamp: raw.date * 1000, canRead: () => true,
      reference: raw.reply_to_message ? { messageId: id(raw.reply_to_message.message_id) } : undefined,
      async editBoard(boardId, text) {
        const number = typeof boardId === 'string' ? Number(boardId.split(':').at(-1)) : NaN;
        if (!Number.isSafeInteger(number) || number < 1 || id(number) !== boardId) {
          throw new Error('Expected a Telegram board message ID in this topic.');
        }
        await deliver({ content: text }, number);
      },
      async reply(payload) {
        const sent = await deliver(payload);
        return { id: id(sent.message_id), edit: next => deliver(next, sent.message_id), isGone: error => error?.gone === true };
      },
    };
  }

  async function dispatch(update, handle, since) {
    const raw = update.message ?? update.edited_message;
    if (!isGroup(raw?.chat) || !channels.has(String(raw.chat.id)) || !raw.from ||
        raw.from.is_bot || raw.sender_chat || raw.forward_origin || raw.via_bot ||
        (users && !users.has(String(raw.from.id)))) return;
    const roomId = ['telegram', bot.id, raw.chat.id, topic(raw)].join(':');
    if (signal.aborted) return;
    const msg = normalize(raw, roomId);
    const key = roomId + '/' + msg.author.id;
    msg.authorized = () => !signal.aborted && consent.has(msg);
    if (update.edited_message) {
      downloading.delete(msg.id);
      if (consent.has(msg)) handle.edited(msg);
      return;
    }
    const addressedToMe = addressed(raw, bot);
    if (!addressedToMe) return;
    const { action, content } = addressedToMe;
    const fresh = raw.date >= since && raw.date * 1000 >= Date.now() - 120_000;
    if (action === 'revoke') {
      notices.delete(key);
      for (const [id, owner] of downloading) if (owner === key) downloading.delete(id);
      consent.revoke(msg);
      await handle.revoke(msg);
      if (fresh) await msg.reply({ content: 'You’re opted out here. I’ve cleared your saved exchanges in this topic.' });
      return;
    }
    if (!fresh) return;
    if (action === 'consent' && notices.get(key)?.ready && notices.get(key).expires > Date.now()) {
      notices.delete(key);
      consent.grant(msg);
      await msg.reply({ content: 'You’re opted in here. Send /ask@' + bot.username + ' followed by your question.' });
      return;
    }
    const granted = consent.has(msg);
    if (!granted || action !== 'ask') {
      for (const [user, entry] of notices) if (entry.expires <= Date.now()) notices.delete(user);
      const notice = { expires: Date.now() + 300_000, ready: false };
      if (!granted) notices.set(key, notice);
      await msg.reply({ content: privacy(bot, granted) });
      notice.ready = true;
      return;
    }
    msg.content = content.replaceAll(token, '[redacted]');
    const photo = raw.photo?.at(-1);
    if (photo) {
      downloading.set(msg.id, key);
      try {
        msg.imageUrl = await download(photo);
        if (!downloading.has(msg.id) || !consent.has(msg) || signal.aborted) return;
      } catch {
        if (downloading.has(msg.id) && !signal.aborted) await msg.reply({ content: 'I couldn’t read this photo. Please try a smaller JPEG or PNG.' });
        return;
      } finally {
        downloading.delete(msg.id);
      }
    }
    await handle(msg);
  }

  async function poll(handle) {
    const since = Math.floor(Date.now() / 1000);
    let offset = 0;
    let delay = 1000;
    let inFlight = 0;
    while (!signal.aborted) {
      try {
        const updates = await request('getUpdates', {
          offset, timeout: 25, limit: 50, allowed_updates: ['message', 'edited_message'],
        });
        delay = 1000;
        for (const update of updates) {
          if (signal.aborted || !Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
          offset = update.update_id + 1;
          if (inFlight >= 32 && !update.edited_message && !update.message?.text?.startsWith('/revoke@')) continue;
          inFlight++;
          dispatch(update, handle, since).catch(error => {
            if (!signal.aborted) reportError('Telegram request failed', error);
          }).finally(() => { inFlight--; });
        }
      } catch (error) {
        if (signal.aborted) break;
        reportError('Telegram polling failed', error);
        if ([401, 404, 409].includes(error.status)) break;
        await sleep(Math.max(delay, (error.retryAfter || 0) * 1000), undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  return {
    check,
    get allowedUsers() { return users && bot ? new Set([...users].map(userId)) : null; },
    start(handle) {
      if (!bot || !consent || polling || signal.aborted) throw new Error('Telegram is not ready for polling.');
      polling = poll(handle);
    },
    stop() {
      controller.abort();
      notices.clear();
      downloading.clear();
      return polling;
    },
  };
}

module.exports = { createTelegram };
