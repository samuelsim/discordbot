'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegram } = require('../src/adapters/telegram');

const token = '42:offline_test_value';
const bot = { id: 42, username: 'KiraraBot', is_bot: true };
const group = { id: -800, type: 'supergroup' };
const alex = { id: 10, username: 'Alex', is_bot: false };
const ask = '/ask@KiraraBot ';
const ok = result => Response.json({ ok: true, result });
const settled = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { granted = true, users = null, overrides = {}, onMessage } = {}) {
  const calls = [];
  const optIns = new Set();
  const key = msg => msg.roomId + '/' + msg.author.id;
  const consent = {
    has: msg => granted || optIns.has(key(msg)),
    grant: msg => optIns.add(key(msg)),
    revoke: msg => optIns.delete(key(msg)),
  };
  const handle = t.mock.fn(onMessage);
  handle.edited = t.mock.fn();
  handle.revoke = t.mock.fn();
  let cursor = 0;
  let poll;
  const methods = {
    getMe: () => ok(bot),
    getChat: () => ok(group),
    getChatMember: () => ok({ status: 'member' }),
    getWebhookInfo: () => ok({ url: '' }),
    sendMessage: () => ok({ message_id: 501 }),
    editMessageText: () => ok({ message_id: 501 }),
    editMessageMedia: () => ok({ message_id: 501 }),
    sendDocument: () => ok({ message_id: 502 }),
    ...overrides,
  };
  const fetch = async (url, options) => {
    const method = url.split('/').at(-1);
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    calls.push({ method, body, redirect: options.redirect });
    if (method !== 'getUpdates') return methods[method](body);
    poll = Promise.withResolvers();
    options.signal.addEventListener('abort', () => poll.reject(options.signal.reason), { once: true });
    return poll.promise;
  };
  const adapter = createTelegram({ token, channels: new Set(['-800']), users }, { fetch, consent });
  t.after(() => adapter.stop());
  async function start() {
    await adapter.check();
    adapter.start(handle);
  }
  function update(text, fields = {}, edited = false) {
    const id = ++cursor;
    const msg = { text, date: Math.floor(Date.now() / 1000), message_id: id, chat: group, from: alex, ...fields };
    return { update_id: id, [edited ? 'edited_message' : 'message']: msg };
  }
  async function feed(...updates) {
    poll.resolve(ok(updates));
    await settled();
  }
  const sent = name => calls.filter(c => c.method === name).map(c => c.body);
  return { adapter, handle, start, calls, feed, update, sent, consent,
    rejectPoll: result => poll.resolve(Response.json({ ok: false, ...result })) };
}

test('Telegram check verifies group access without messaging, consuming updates or replacing webhooks', async t => {
  const { adapter, calls } = fixture(t);
  assert.equal((await adapter.check()).channels, 1);
  assert.deepEqual(calls.map(c => c.method), ['getMe', 'getWebhookInfo', 'getChat', 'getChatMember']);
  assert.throws(() => createTelegram({ token, channels: new Set() }));
  for (const overrides of [
    { getWebhookInfo: () => ok({ url: 'https://example.invalid/hook' }) },
    { getChat: () => ok({ ...group, type: 'private' }) },
    { getChatMember: () => ok({ status: 'left' }) },
    { getChatMember: () => ok({ status: 'restricted', is_member: true, can_send_messages: false }) },
    { getMe: () => { throw new Error('sensitive ' + token); } },
  ]) {
    const blocked = fixture(t, { overrides });
    await assert.rejects(blocked.adapter.check(), error => !error.message.includes(token));
    assert.throws(() => blocked.adapter.start(blocked.handle));
  }
});

test('only fresh, explicitly addressed human group messages reach core, once per update', async t => {
  const { start, update, feed, sent, handle, adapter } = fixture(t, { users: new Set(['10']) });
  await start();
  const valid = update(ask + 'hello');
  await feed(valid, valid,
    update('ambient chat'), update('/ask@OtherBot wrong bot'), update('/ask unaddressed'),
    update(ask + 'other', { chat: { ...group, id: -801 } }),
    update(ask + 'dm', { chat: { ...group, type: 'private' } }),
    update(ask + 'bot', { from: { ...alex, is_bot: true } }),
    update(ask + 'other person', { from: { ...alex, id: 11 } }),
    update(ask + 'anonymous', { sender_chat: group }),
    update(ask + 'forward', { forward_origin: {} }),
    update(ask + 'offline', { date: Math.floor(Date.now() / 1000) - 5 }));
  await feed(valid);
  assert.equal(sent('getUpdates')[1].offset, 12);
  assert.equal(handle.mock.callCount(), 1);
  const msg = handle.mock.calls[0].arguments[0];
  assert.equal(msg.content, 'hello');
  assert.equal(msg.platform, 'telegram');
  assert.equal(msg.readChannel, undefined);
  assert.equal(msg.roomId, 'telegram:42:-800:0');
  assert.equal(msg.id, msg.roomId + ':1');
  assert.ok(adapter.allowedUsers.has(msg.author.id));
  assert.equal(sent('sendMessage').length, 0);
});

test('privacy notice, consent and revocation are isolated by account and topic', async t => {
  const { start, update, feed, sent, handle } = fixture(t, { granted: false });
  await start();
  const topic = { is_topic_message: true, message_thread_id: 61 };
  const agree = '/consent@KiraraBot';
  await feed(update(ask + 'question', { ...topic, photo: [{ file_id: 'never-read' }] }));
  assert.equal(sent('getFile').length, 0);
  assert.equal(handle.mock.callCount(), 0);
  const notice = sent('sendMessage')[0];
  assert.match(notice.text, /OpenAI.*30 days.*\/consent@KiraraBot.*\/revoke@KiraraBot/);
  assert.equal(notice.message_thread_id, 61);
  await feed(update(agree, topic));
  await feed(update(ask + 'question', topic),
    update(ask + 'other user', { ...topic, from: { ...alex, id: 12 } }),
    update(ask + 'other topic', { ...topic, message_thread_id: 62 }));
  assert.equal(handle.mock.callCount(), 1);
  await feed(update('/revoke@KiraraBot', topic));
  assert.equal(handle.revoke.mock.callCount(), 1);
  assert.equal(handle.revoke.mock.calls[0].arguments[0].roomId, 'telegram:42:-800:61');
  await feed(update(ask + 'after withdrawal', topic));
  assert.equal(handle.mock.callCount(), 1);
});

test('a former participant can still withdraw without regaining access', async t => {
  const users = new Set(['10']);
  const { start, update, feed, sent, handle, consent } = fixture(t, { users, granted: false });
  await start();
  await feed(update('/privacy@KiraraBot'));
  await feed(update('/consent@KiraraBot'));
  await feed(update(ask + 'before'));
  const msg = handle.mock.calls[0].arguments[0];
  assert.equal(msg.authorized(), true);
  users.clear();
  assert.equal(msg.authorized(), false);
  const withdraw = t.mock.fn((request, cleanup) => {
    assert.equal(request.authorized(), false);
    cleanup();
    consent.revoke(request);
  });
  consent.withdraw = withdraw;
  await feed(update(ask + 'blocked'), update('/revoke@KiraraBot', { forward_origin: {} }),
    update('/revoke@KiraraBot', { chat: { ...group, id: -801 } }), update('/revoke@OtherBot'));
  assert.equal(handle.mock.callCount(), 1);
  assert.equal(consent.has(msg), true);
  await feed(update('/revoke@KiraraBot'));
  assert.equal(withdraw.mock.callCount(), 1);
  assert.equal(handle.revoke.mock.callCount(), 1);
  assert.equal(msg.authorized(), false);
  assert.match(sent('sendMessage').at(-1).text, /opted out/);
});

test('a failed checkpoint can be retried even after removal from the allowlist', async t => {
  const users = new Set(['10']);
  const { start, feed, update, consent, handle, sent } = fixture(t, { granted: false, users });
  t.mock.method(console, 'error', () => {});
  await start();
  await feed(update('/privacy@KiraraBot'));
  await feed(update('/consent@KiraraBot'));
  users.clear();
  consent.withdraw = (msg, cleanup) => {
    cleanup();
    consent.revoke(msg);
    throw new Error('synthetic storage failure');
  };
  await feed(update('/revoke@KiraraBot'));
  assert.equal(handle.revoke.mock.callCount(), 1);
  assert.match(sent('sendMessage').at(-1).text, /retry \/revoke@KiraraBot/);
  assert.doesNotMatch(sent('sendMessage').at(-1).text, /opted out|synthetic/);
  consent.withdraw = (msg, cleanup) => { cleanup(); consent.revoke(msg); };
  await feed(update('/revoke@KiraraBot'));
  assert.equal(handle.revoke.mock.callCount(), 2);
  assert.match(sent('sendMessage').at(-1).text, /opted out/);
});

test('bursts queue without dropping questions, and edits and withdrawals bypass the queue', async t => {
  const gate = Promise.withResolvers();
  const { start, update, feed, handle, sent } = fixture(t, { onMessage: () => gate.promise });
  await start();
  const questions = Array.from({ length: 50 }, (_, i) =>
    update(ask + i, { from: { ...alex, id: 100 + i } }));
  await feed(...questions);
  assert.equal(handle.mock.callCount(), 32);
  await feed(update(undefined, { caption: '/REVOKE@KiraraBot', from: questions[40].message.from }),
    update('edit', { from: questions[42].message.from, message_id: questions[42].message.message_id }, true));
  assert.equal(handle.revoke.mock.callCount(), 1);
  assert.equal(handle.edited.mock.callCount(), 1);
  assert.match(sent('sendMessage')[0].text, /opted out/);
  gate.resolve();
  await settled();
  assert.deepEqual(handle.mock.calls.map(c => c.arguments[0].content),
    questions.map((_, i) => i).filter(i => i !== 40 && i !== 42).map(String));
});

test('backpressure pauses polling while the queue is full and shutdown releases it', async t => {
  const gate = Promise.withResolvers();
  const { adapter, start, update, feed, handle, sent } = fixture(t, { onMessage: () => gate.promise });
  await start();
  for (let i = 0; i < 2; i++) await feed(...Array.from({ length: 50 }, () => update(ask + 'question')));
  assert.equal(sent('getUpdates').length, 2);
  await adapter.stop();
  gate.resolve();
  await settled();
  assert.equal(handle.mock.callCount(), 32);
});

test('polling conflicts are visible without revealing the API response', async t => {
  const { start, rejectPoll, sent } = fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  await start();
  rejectPoll({ error_code: 409, description: 'sensitive ' + token });
  await settled();
  assert.equal(sent('getUpdates').length, 1);
  const [message] = log.mock.calls[0].arguments;
  assert.match(message, /polling stopped.*another bot instance.*409/);
  assert.doesNotMatch(message, /sensitive|offline_test_value/);
});

test('direct mentions and replies retain topic and reference identity, edits never regenerate', async t => {
  const { start, update, feed, sent, handle } = fixture(t);
  await start();
  const topic = { is_topic_message: true, message_thread_id: 123 };
  await feed(update('🐾 @KiraraBot hi', { ...topic, entities: [{ type: 'mention', offset: 3, length: 10 }] }),
    update('again', { ...topic, reply_to_message: { from: bot, message_id: 501 } }),
    update('not addressed', { ...topic, reply_to_message: { from: alex, message_id: 1 } }),
    update('edited', { ...topic, message_id: 1 }, true));
  assert.equal(handle.mock.callCount(), 2);
  const [first, next] = handle.mock.calls.map(c => c.arguments[0]);
  assert.equal(first.content.trim(), '🐾  hi');
  assert.equal(handle.edited.mock.calls[0].arguments[0].id, first.id);
  const reply = await first.reply({ content: 'Working' });
  assert.equal(next.reference.messageId, reply.id);
  await reply.edit({ content: '🐾 [example.org](<https://example.org/>)' });
  const edit = sent('editMessageText')[0];
  assert.equal(edit.message_id, 501);
  assert.deepEqual(edit.entities, [{ type: 'text_link', offset: 3, length: 11, url: 'https://example.org/' }]);
  assert.equal(sent('sendMessage')[0].reply_parameters.message_id, 1);
});

test('board edits require a canonical message ID in the current bot, group and topic', async t => {
  const { start, feed, update, handle, sent } = fixture(t);
  await start();
  await feed(update(ask + 'plan', { is_topic_message: true, message_thread_id: 18 }));
  const msg = handle.mock.calls[0].arguments[0];
  const board = await msg.reply({ content: 'Initial plan' });
  for (const invalid of [
    'telegram:43:-800:18:501', 'telegram:42:-801:18:501', 'telegram:42:-800:17:501',
    '501', 'telegram:42:-800:18:0501', board.id + ':1', msg.roomId + ':0', undefined,
  ]) await assert.rejects(msg.editBoard(invalid, 'No'), /board message ID/);
  assert.equal(sent('editMessageText').length, 0);
  await msg.editBoard(board.id, 'Updated plan');
  assert.equal(sent('sendMessage').length, 1);
  const [edit] = sent('editMessageText');
  assert.equal(edit.message_id, 501);
  assert.equal(edit.chat_id, group.id);
  assert.equal(edit.text, 'Updated plan');
});

test('authorized photos use bounded data URLs, and output files replace the original text reply', async t => {
  const bytes = Buffer.from('ffd8ffdb010203', 'hex');
  const { start, feed, update, calls, handle, sent } = fixture(t, { overrides: {
    getFile: () => ok({ file_path: 'photos/file_1.jpg' }),
    'file_1.jpg': () => new Response(bytes),
  } });
  await start();
  await feed(update(undefined, { caption: ask + 'describe', photo: [{ file_id: 'mock' }] }));
  const msg = handle.mock.calls[0].arguments[0];
  assert.equal(msg.imageUrl, 'data:image/jpeg;base64,' + bytes.toString('base64'));
  assert.ok(!JSON.stringify(msg).includes(token));
  assert.ok(calls.every(c => c.redirect === 'error'));
  const reply = await msg.reply({ content: 'Thinking' });
  const files = ['first.png', 'more.md'].map(name => ({ name, attachment: bytes }));
  await reply.edit({ content: 'Caption', files });
  const media = sent('editMessageMedia')[0];
  assert.equal(media.get('message_id'), '501');
  assert.equal(JSON.parse(media.get('media')).caption, 'Caption');
  assert.deepEqual(Buffer.from(await media.get('document').arrayBuffer()), bytes);
  assert.equal(sent('sendDocument')[0].get('document').name, 'more.md');
});

test('oversized attachments and unsafe download paths never reach OpenAI', async t => {
  const { start, feed, update, handle, sent } = fixture(t, { overrides: {
    getFile: () => ok({ file_path: '../secret.jpg' }),
  } });
  await start();
  await feed(update(ask + 'first', { photo: [{ file_size: 50_000_000, file_id: 'big' }] }),
    update(ask + 'second', { photo: [{ file_id: 'bad-path' }] }));
  assert.equal(sent('getFile').length, 1);
  assert.equal(sent('secret.jpg').length, 0);
  assert.equal(handle.mock.callCount(), 0);
});
