'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const { parseConfig: parseSettings } = require('../src/config');
const parseConfig = env => parseSettings(env).discord;
const { createKirara } = require('../src/core');
const { discordHandler } = require('../src/adapters/discord');
const { splitReply } = require('../src/delivery');
const { help } = require('../src/conversation');
const { FAILURE } = require('../src/errors');
const { ChannelMemory, RETENTION } = require('../src/memory');

const channelId = '1234567890123456789';
const bot = { id: '99', username: 'Kitty', bot: true };
const env = { CHANNEL_IDS: channelId, TOKEN: 'test', OPENAI_API_KEY: 'test' };
const config = parseConfig(env);
const image = { contentType: 'image/png', url: 'https://cdn.discordapp.com/test.png' };

let memory;
test.beforeEach(t => {
  t.mock.method(console, 'log', () => {});
  memory = new ChannelMemory(':memory:', async batch => batch.map(x => x.question));
  t.after(() => memory.close());
});

function handler(generate, settings = config) {
  return discordHandler(settings, createKirara({ generate, memory, allowedUsers: settings.users }));
}

test('accepts DISCORD_TOKEN on its own and gives it precedence over TOKEN', () => {
  assert.equal(parseConfig({ ...env, TOKEN: undefined, DISCORD_TOKEN: 'alternate' }).token, 'alternate');
  assert.equal(parseConfig({ ...env, DISCORD_TOKEN: 'alternate' }).token, 'alternate');
});

function message(overrides = {}) {
  const edits = [];
  const replies = [];
  const fetches = [];
  const history = new Collection();
  return {
    id: '10', channelId, get roomId() { return '99/server/' + this.channelId; }, guildId: 'server', client: { user: bot },
    author: { id: '1', username: 'Alex', bot: false },
    member: { permissionsIn: () => ({ has: () => true }) },
    mentions: { users: new Collection([[bot.id, bot]]) }, content: '<@99> Hello',
    attachments: new Collection(),
    edits, replies, fetches, history,
    channel: { messages: { async fetch(options) { fetches.push(options); return history; } } },
    async reply(payload) {
      replies.push(payload);
      return { id: this.id + "-answer", async edit(update) { edits.push(update); } };
    },
    ...overrides,
  };
}

test('keeps IDs exact in both old and new config files and rejects an unsafe config', () => {
  const ids = [channelId, '1234567890123456780'];
  assert.deepEqual([...parseConfig({ ...env, CHANNEL_IDS: "[ '1234567890123456789', '1234567890123456780' ]" }).channels], ids);
  assert.deepEqual([...parseConfig({ ...env, CHANNEL_IDS: ids.join(', ') }).channels], ids);
  assert.throws(() => parseConfig({ ...env, TOKEN: '' }), /TOKEN/);
  assert.throws(() => parseConfig({ ...env, CHANNEL_IDS: '*' }), /CHANNEL_IDS/);
});

test('ignores DMs, channel substrings, bots, webhooks, other users and non-mentions', async () => {
  const generate = test.mock.fn();
  const handle = handler(generate, { ...config, users: new Set(['1']) });
  for (const overrides of [
    { guildId: null }, { channelId: channelId.slice(1) }, { author: bot }, { webhookId: '123' },
    { author: { id: '2' } }, { mentions: { users: new Set() } },
  ]) {
    const msg = message(overrides);
    await handle(msg);
    assert.equal(msg.replies.length, 0);
  }
  assert.equal(generate.mock.callCount(), 0);
});

test('keeps speakers and replies linked across interleaved turns, without repeating old images', async () => {
  const generate = test.mock.fn(async () => ({ text: 'A kitten.' }));
  const handle = handler(generate, { ...config, channels: new Set([channelId, 'other']) });
  const first = message({ id: '11', content: '<@!99> Look', attachments: new Collection([['file', image]]) });
  const kim = { id: '2', username: 'Kim' };
  await handle(first);
  await handle(message({ id: '12', author: kim, content: '<@99> What is its name?' }));
  await handle(message({ id: '13', reference: { messageId: '11-answer' } }));
  await handle(message({ id: '14', channelId: 'other', author: kim }));
  const inputs = generate.mock.calls.map(c => c.arguments[0].input);
  assert.deepEqual(first.fetches, []);
  assert.equal(inputs[0][0].content[1].image_url, image.url);
  assert.doesNotMatch(JSON.stringify(inputs[2]), /cdn.discordapp|Recent speakers/);
  assert.match(inputs[2][0].content, /Alex \(U1\): Look/);
  assert.equal(inputs[2][1].content, '[#2 replying to #1] A kitten.');
  assert.match(inputs[2][2].content, /Kim \(U2\)/);
  assert.match(inputs[2].at(-1).content[0].text, /replying to #2\] Alex \(U1\)/);
  assert.equal(inputs[3].length, 1);
});

test('namesakes keep distinct answers when the second request finishes first', async () => {
  const wait = Promise.withResolvers();
  const generate = test.mock.fn(({ userId }) => userId === '1' ? wait.promise : { text: 'Coffee.' });
  const handle = handler(generate);
  const now = Date.now();
  const first = message({ id: '21', createdTimestamp: now - 2, content: '<@99> Tea?' });
  const second = message({ id: '22', createdTimestamp: now - 1, content: '<@99> Coffee?',
    author: { id: '2', username: 'Alex' } });
  const pending = handle(first);
  await handle(second);
  assert.equal(second.edits[0].content, 'Coffee.');
  assert.deepEqual(first.edits, []);
  wait.resolve({ text: 'Tea.' });
  await pending;
  await handle(message({ id: '23', author: second.author, reference: { messageId: '21-answer' } }));
  const { input } = generate.mock.calls[2].arguments[0];
  assert.match(input[0].content, /Alex \(U1\): Tea\?/);
  assert.equal(input[1].content, '[#2 replying to #1] Tea.');
  assert.match(input[2].content, /Alex \(U2\): Coffee\?/);
  assert.equal(input[3].content, '[#4 replying to #3] Coffee.');
  assert.match(input[4].content[0].text, /replying to #2\] Alex \(U2\)/);
});

test('temporary channel context excludes unrelated rooms, old chat, webhooks and bot exchanges', async () => {
  const msg = message({ content: '<@99> What did they just discuss?', reference: { messageId: '5' } });
  const plain = { mentions: { users: new Collection() }, createdTimestamp: Date.now() };
  msg.history.set('9', message({ ...plain, author: bot, content: 'other bot' }));
  msg.history.set('8', message({ ...plain, guildId: 'elsewhere' }));
  msg.history.set('7', message({ ...plain, channelId: 'elsewhere' }));
  msg.history.set('6', message({ ...plain, webhookId: 'secret' }));
  msg.history.set('5', message({ ...plain, id: '5', content: 'a temporary remark' }));
  msg.history.set('4', message({ ...plain, createdTimestamp: Date.now() - RETENTION - 1 }));
  msg.history.set('3', message({ content: '<@99> forget what I just said' }));
  await handler(async ({ readChannel }) => {
    assert.deepEqual(await readChannel(), [{ author: 'Alex', text: 'a temporary remark', repliedTo: true }]);
    return { text: 'They discussed a temporary remark.', usedChannel: true };
  }, { ...config, channelContext: true })(msg);
  assert.deepEqual(msg.fetches, [{ before: '10', limit: 50, cache: false }]);
  assert.deepEqual(memory.recall(msg, 'remark'), []);
  assert.match(msg.edits[0].content, /temporary remark/);
});

test('cannot fetch ordinary chat after the person cancels the request', async () => {
  const msg = message();
  const handle = handler(async ({ readChannel }) => {
    handle.remove(msg);
    await readChannel();
  }, { ...config, channelContext: true });
  await handle(msg);
  assert.deepEqual(msg.fetches, []);
  assert.equal(msg.edits[0].content, 'Request cancelled.');
});

async function ask(handle, id, text, overrides = {}) {
  const msg = message({ id, content: '<@99> ' + text, ...overrides });
  await handle(msg);
  return msg.replies[0].content;
}

test('memory policy and personal recall are local, scoped and require history permission for excerpts', async () => {
  const generate = test.mock.fn();
  const handle = handler(generate);
  await memory.save(message({ id: 'tea' }), 'tea-answer', 'I enjoy oolong', 'private answer');
  await memory.save(message({ id: 'other', author: { id: '2', username: 'Alex' } }), 'b', 'Coffee', 'Yes');
  assert.match(await ask(handle, '1', 'How long do you remember our conversations?'), /30 days/i);
  const recall = await ask(handle, '2', 'What do you remember about me?');
  assert.match(recall, /oolong/);
  assert.doesNotMatch(recall, /coffee|private answer/i);
  const denied = await ask(handle, '3', 'Show me my memories', {
    member: { permissionsIn: () => ({ has: () => false }) },
  });
  assert.match(denied, /Read Message History/);
  assert.doesNotMatch(denied, /oolong/);
  assert.equal(memory.own(message()).length, 1);
  assert.equal(generate.mock.callCount(), 0);
});

test('topic confirmation deletes only the initial selection for this speaker in this room', async () => {
  const generate = test.mock.fn();
  const handle = handler(generate, { ...config, channels: new Set([channelId, 'other']) });
  const author = { id: '2', username: 'Alex' };
  const other = message({ id: 'other-person', author });
  const elsewhere = message({ id: 'other-room', channelId: 'other' });
  await memory.save(message({ id: 'tea' }), 'tea-answer', 'Oolong tea', 'Yes');
  await memory.save(message({ id: 'coffee' }), 'coffee-answer', 'Coffee', 'Yes');
  await memory.save(other, 'a', 'Tea', 'Yes');
  await memory.save(elsewhere, 'b', 'Tea', 'Yes');
  assert.match(await ask(handle, '1', 'Please forget what I said about tea'), /1 saved exchange/);
  await ask(handle, '2', 'Yes, forget it', { author });
  await ask(handle, '3', 'Yes, forget it', { channelId: 'other' });
  await ask(handle, '4', 'Yes');
  assert.equal(memory.own(message()).length, 2);
  await memory.save(message({ id: 'new' }), 'new-answer', 'More tea', 'Yes');
  assert.match(await ask(handle, '5', 'Yes', { reference: { messageId: '1-answer' } }), /forgotten 1/);
  assert.deepEqual(memory.own(message()).map(row => row.questionId), ['new', 'coffee']);
  assert.equal(memory.own(other).length, 1);
  assert.equal(memory.own(elsewhere).length, 1);
  assert.equal(generate.mock.callCount(), 0);
});

test('forget this targets only your own referenced Discord exchange', async () => {
  const handle = handler(test.mock.fn());
  await memory.save(message({ id: 'first' }), 'first-answer', 'Tea', 'Yes');
  await memory.save(message({ id: 'last' }), 'last-answer', 'Coffee', 'Yes');
  const reference = { messageId: 'first-answer' };
  await ask(handle, '1', 'Forget this', { reference, author: { id: '2', username: 'Alex' } });
  assert.equal(memory.own(message()).length, 2);
  assert.match(await ask(handle, '2', 'Forget this', { reference }), /forgotten 1/);
  assert.deepEqual(memory.own(message()).map(row => row.questionId), ['last']);
});

test('cancelling a proposal and negated requests never erase prior exchanges', async () => {
  const handle = handler(async () => ({ text: 'OK.' }));
  await memory.save(message({ id: 'first' }), 'answer', 'Jasmine tea', 'Yes');
  assert.match(await ask(handle, '1', 'Forget everything about me'), /all 1 saved exchange/);
  assert.match(await ask(handle, '2', 'No, keep it'), /keep/i);
  await ask(handle, '3', 'Yes, forget it');
  await ask(handle, '4', 'Don’t forget what I just said');
  assert.equal(memory.own(message(), { targetId: 'first' }).length, 1);
});

test('model-suggested forgetting needs explicit confirmation before the proposal expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const handle = handler(async () => ({ memoryRequest: { action: 'last' } }));
  await memory.save(message({ id: 'first' }), 'answer', 'Breakfast', 'Yes');
  const suggestion = message({ id: '1', content: '<@99> I would rather you let that one go' });
  await handle(suggestion);
  assert.match(suggestion.edits[0].content, /Should I forget/);
  assert.equal(memory.own(message()).length, 1);
  now += 120_001;
  await ask(handle, '2', 'Yes, forget it');
  assert.equal(memory.own(message()).length, 1);
  await ask(handle, '3', 'Forget everything about me');
  await ask(handle, '4', 'Yes, forget it');
  assert.deepEqual(memory.own(message()), []);
});

test('asking whether forgetting is possible requires confirmation even for the latest exchange', async () => {
  const handle = handler(test.mock.fn());
  await memory.save(message({ id: 'first' }), 'answer', 'Breakfast', 'Yes');
  assert.match(await ask(handle, '1', 'Will you forget my last message?'), /Should I forget/);
  assert.equal(memory.own(message()).length, 1);
  await ask(handle, '2', 'No, keep it');
  assert.equal(memory.own(message()).length, 1);
  await ask(handle, '3', 'Please forget my last message');
  assert.equal(memory.own(message()).length, 0);
});

test('a late Discord reply cannot revive a withdrawn deletion request', async () => {
  const handle = handler(test.mock.fn());
  await memory.save(message({ id: 'first' }), 'answer', 'Breakfast', 'Yes');
  const wait = Promise.withResolvers();
  const source = message({ id: '1', content: '<@99> Forget everything about me', reply: () => wait.promise });
  const sending = handle(source);
  handle.remove(source);
  wait.resolve({ id: '2' });
  await sending;
  await ask(handle, '3', 'Yes, forget it');
  assert.equal(memory.own(message()).length, 1);
});

test('a model suggestion alone cannot publish saved excerpts', async () => {
  const handle = handler(async () => ({ memoryRequest: { action: 'recall' } }));
  await memory.save(message({ id: 'first' }), 'answer', 'Breakfast', 'Yes');
  const msg = message({ content: '<@99> What is memory?' });
  await handle(msg);
  assert.doesNotMatch(msg.edits[0].content, /Breakfast/);
  assert.equal(memory.own(message()).length, 1);
});

test('natural text and image replies support a caption, without saving any binary data', async () => {
  const png = Buffer.from('mock image bytes');
  const generate = test.mock.fn(async () => ({ images: [png], text: 'Here you go!' }));
  const msg = message({ content: '<@!99> Draw a planet please' });
  await handler(generate)(msg);
  assert.match(generate.mock.calls[0].arguments[0].input.at(-1).content[0].text, /Draw a planet please/);
  assert.equal(msg.edits[0].files[0].name, 'kirara-1.png');
  assert.equal(msg.edits[0].files[0].attachment, png);
  assert.equal(msg.edits[0].content, 'Here you go!');
  const saved = memory.recall(msg, '');
  assert.match(saved[0].answer, /Image generated/);
  assert.doesNotMatch(JSON.stringify(saved), /mock image bytes/);
});

test('bare mentions and unsupported file-only messages return help without calling OpenAI', async () => {
  const generate = test.mock.fn();
  const msg = message({ content: '<@99>', attachments: new Collection([['x', { contentType: 'text/plain' }]]) });
  await handler(generate)(msg);
  assert.deepEqual(msg.replies, [{ content: help() }]);
  assert.equal(generate.mock.callCount(), 0);
});

test('never grants channel history to a member who cannot read it', async () => {
  const msg = message({ member: { permissionsIn: () => ({ has: () => false }) } });
  await memory.save({ ...msg, id: '8' }, '9', 'private question', 'private reply');
  const generate = test.mock.fn(async () => ({ text: 'I have no context.' }));
  await handler(generate, { ...config, channelContext: true })(msg);
  const args = generate.mock.calls[0].arguments[0];
  assert.equal(args.readChannel, undefined);
  assert.equal(args.input.length, 1);
  assert.doesNotMatch(JSON.stringify(args.input), /private/);
});

test('forgetting or deleting a question in flight prevents the reply and memory write', async () => {
  for (const action of ['forget', 'delete']) {
    const started = Promise.withResolvers();
    const wait = Promise.withResolvers();
    const handle = handler(() => { started.resolve(); return wait.promise; });
    const msg = message();
    const pending = handle(msg);
    await started.promise;
    if (action === 'delete') handle.remove(msg);
    else await handle(message({ id: '11', content: '<@99> forget what I just said' }));
    wait.resolve({ text: 'obsolete' });
    await pending;
    assert.equal(msg.edits[0].content, 'Request cancelled.');
    assert.deepEqual(memory.recall(msg, ''), []);
  }
});

test('ignores simultaneous requests by one user and unlocks after success', async () => {
  const generate = test.mock.fn(async () => ({ text: 'Hello' }));
  const handle = handler(generate);
  const second = message();
  await Promise.all([handle(message()), handle(second)]);
  assert.equal(second.replies.length, 0);
  const third = message();
  await handle(third);
  assert.equal(third.edits[0].content, 'Hello');
  assert.equal(generate.mock.callCount(), 2);
});

async function slowRequest(t, edit) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const advance = async (ms = 8000) => {
    t.mock.timers.tick(ms);
    // Let async edits settle before advancing the next simulated interval.
    await new Promise(resolve => setImmediate(resolve));
  };
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const msg = message();
  if (edit) {
    const reply = msg.reply.bind(msg);
    msg.reply = async payload => ({ ...await reply(payload), edit });
  }
  const generate = t.mock.fn(args => { started.resolve(args); return result.promise; });
  const handle = handler(generate, { ...config, channels: new Set([channelId, 'other']) });
  const done = handle(msg);
  const { onProgress, signal } = await started.promise;
  return { msg, handle, generate, result, done, advance, onProgress, signal };
}

test('progress coalesces stage updates into one timed edit per interval and stops after delivery', async t => {
  const { msg, result, done, advance, onProgress } = await slowRequest(t);
  onProgress('thinking');
  onProgress('searching');
  onProgress('searching');
  await advance(7999);
  assert.equal(msg.edits.length, 0);
  await advance(1);
  assert.equal(msg.edits.length, 1);
  assert.match(msg.edits[0].content, /\b8s\b/);
  onProgress('reading');
  await advance();
  assert.equal(msg.edits.length, 2);
  assert.match(msg.edits[1].content, /\b16s\b/);
  assert.notEqual(msg.edits[0].content.replace('8s', ''), msg.edits[1].content.replace('16s', ''));
  onProgress('drawing');
  for (let i = 0; i < 6; i++) await advance();
  assert.equal(msg.edits.length, 8);
  assert.match(msg.edits.at(-1).content, /\b1m 04s\b/);
  result.resolve({ text: 'Final answer' });
  await done;
  onProgress('writing');
  await advance(24000);
  assert.equal(msg.replies.length, 1);
  assert.equal(msg.edits.length, 9);
  assert.equal(msg.edits.at(-1).content, 'Final answer');
});

test('the final edit waits for a delayed progress edit to finish', async t => {
  const gate = Promise.withResolvers();
  const edits = [];
  const { done, advance, result } = await slowRequest(t, async payload => {
    edits.push(payload.content);
    if (edits.length === 1) await gate.promise;
  });
  await advance();
  assert.equal(edits.length, 1);
  result.resolve({ text: 'Complete' });
  await advance(16000);
  assert.equal(edits.length, 1);
  gate.resolve();
  await done;
  assert.equal(edits.length, 2);
  assert.equal(edits[1], 'Complete');
});

test('partial status edits cannot cancel the bot, but editing the user question can', async t => {
  const { msg, handle, result, signal, done, advance, onProgress } = await slowRequest(t);
  onProgress('searching');
  onProgress('thinking');
  onProgress('an unexpected private string');
  await advance();
  const status = msg.edits[0].content;
  assert.match(status, /thinking/i);
  assert.match(status, /web search/i);
  assert.doesNotMatch(status, /private string/);
  const partial = { id: msg.id + '-answer', client: msg.client, channelId: msg.channelId };
  handle.edited(partial, { ...partial, content: status, editedTimestamp: Date.now() });
  assert.equal(signal.aborted, false);
  handle.edited(msg, { ...msg, content: 'Updated', editedTimestamp: Date.now() });
  assert.equal(signal.aborted, true);
  result.reject(signal.reason);
  await done;
  assert.equal(msg.edits.at(-1).content, 'Request cancelled.');
});

test('a rejected progress update does not prevent the final reply', async t => {
  t.mock.method(console, 'error', () => {});
  const edits = [];
  const { done, advance, result } = await slowRequest(t, async payload => {
    edits.push(payload.content);
    if (edits.length === 1) throw new Error('Temporary edit failure');
  });
  await advance();
  result.resolve({ text: 'Recovered' });
  await done;
  assert.equal(edits.length, 2);
  assert.equal(edits[1], 'Recovered');
});

test('progress stops after an API error and never overwrites the error notice', async t => {
  t.mock.method(console, 'error', () => {});
  const { msg, result, done, advance } = await slowRequest(t);
  await advance();
  result.reject(new Error('API unavailable'));
  await done;
  await advance(24000);
  assert.equal(msg.edits.length, 2);
  assert.equal(msg.edits[1].content, FAILURE);
});

test('deleting a question aborts work and stops progress before the generator settles', async t => {
  const { msg, handle, signal, result, done, advance } = await slowRequest(t);
  await advance();
  handle.remove(msg);
  assert.equal(signal.aborted, true);
  await advance(16000);
  assert.equal(msg.edits.length, 1);
  result.resolve({ text: 'Obsolete' });
  await done;
  await advance(16000);
  assert.equal(msg.edits.length, 2);
  assert.match(msg.edits[1].content, /cancel/i);
  assert.deepEqual(memory.own(msg), []);
});

test('the one-minute cancellation hint works only for this speaker in the original channel', async t => {
  await memory.save(message({ id: 'old' }), 'prior', 'My earlier exchange', 'Yes');
  const { msg, handle, generate, result, signal, done, advance } = await slowRequest(t);
  for (let i = 0; i < 8; i++) await advance();
  assert.doesNotMatch(msg.edits.at(-2).content, /cancel this request/i);
  assert.match(msg.edits.at(-1).content, /cancel this request/i);
  const content = '<@99> cancel this request';
  await handle(message({ id: '11', content, author: { id: '2', username: 'Alex' } }));
  await handle(message({ id: '12', content, channelId: 'other' }));
  assert.equal(signal.aborted, false);
  await handle(message({ id: '13', content }));
  assert.equal(signal.aborted, true);
  result.reject(signal.reason);
  await done;
  await advance(24000);
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(msg.edits.length, 9);
  assert.match(msg.edits.at(-1).content, /cancel/i);
  assert.deepEqual(memory.own(msg).map(row => row.questionId), ['old']);
});

test('Discord unknown message aborts generation and prevents later edits to the missing reply', async t => {
  const edit = t.mock.fn(async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); });
  const { msg, generate, result, signal, done, advance } = await slowRequest(t, edit);
  await advance();
  assert.equal(signal.aborted, true);
  result.resolve({ text: 'Too late' });
  await done;
  await advance(16000);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(msg.replies.length, 1);
  assert.deepEqual(memory.own(msg), []);
});

test('splits without dropping characters or splitting a surrogate pair and sends parts in order', async () => {
  const text = 'x'.repeat(1999) + '😺' + 'y'.repeat(2000) + '\nend';
  const parts = splitReply(text);
  assert.ok(parts.every(part => part.length <= 2000 && part.isWellFormed()));
  assert.equal(parts.join(''), text);
  const msg = message();
  await handler(async () => ({ text }))(msg);
  assert.deepEqual([msg.edits[0].content, ...msg.replies.slice(1).map(item => item.content)], parts);
});

test('attaches very long answers instead of flooding a channel', async () => {
  const msg = message();
  const text = 'x'.repeat(8001);
  await handler(async () => ({ text }))(msg);
  assert.equal(msg.edits[0].files[0].attachment.toString(), text);
  assert.equal(msg.replies.length, 1);
});

test('replaces the pending message on error, hides secrets and unlocks the user', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const fail = new Error('sensitive information');
  fail.status = 500;
  const handle = handler(async () => { throw fail; });
  for (let i = 0; i < 2; i++) {
    const msg = message();
    await handle(msg);
    assert.deepEqual(msg.edits, [{ content: FAILURE }]);
  }
  assert.match(log.mock.calls[0].arguments[0], /500/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /sensitive information/);
});

test('monthly spending, credits, generic quota and throttling get distinct safe notices', async t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const [code, expected] of [
    ['api_key_spend_limit_exceeded', /monthly API spending limit/],
    ['project_spend_limit_exceeded', /monthly API spending limit/],
    ['organization_spend_limit_exceeded', /monthly API spending limit/],
    ['credit_balance_exhausted', /out of API credits/],
    ['insufficient_quota', /API quota/],
    ['rate_limit_exceeded', /too many requests/],
  ]) {
    const generate = test.mock.fn(async () => {
      throw Object.assign(new Error('private details'), { status: 429, code, type: 'insufficient_quota' });
    });
    const msg = message({ content: '<@99> Draw an owl' });
    await handler(generate)(msg);
    assert.equal(generate.mock.callCount(), 1);
    assert.match(msg.edits[0].content, expected);
    assert.doesNotMatch(msg.edits[0].content, /private details|\$200/);
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private details/);
  assert.deepEqual(memory.recall(message(), ''), []);
});

test('a nested key spend error leaves no history and the next user request can succeed', async t => {
  t.mock.method(console, 'error', () => {});
  let calls = 0;
  const handle = handler(async () => {
    if (++calls === 1) throw Object.assign(new Error(), {
      status: 429, error: { type: 'insufficient_quota', code: 'api_key_spend_limit_exceeded' },
    });
    return { text: 'Back online.' };
  });
  const failed = message();
  await handle(failed);
  assert.equal(calls, 1);
  assert.match(failed.edits[0].content, /monthly API spending limit/);
  const next = message({ id: '11' });
  await handle(next);
  assert.equal(next.edits[0].content, 'Back online.');
  assert.deepEqual(memory.recall(next, '').map(row => row.questionId), ['11']);
});

test('preserves a citation across a Discord split', () => {
  const link = '[example.org](<https://example.org/some/path>)';
  const parts = splitReply('a'.repeat(1980) + link);
  assert.equal(parts[1], link);
});
