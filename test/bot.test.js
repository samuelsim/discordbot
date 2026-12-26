'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const { parseConfig } = require('../src/config');
const { createHandler, splitReply } = require('../src/bot');
const { HELP, MEMORY, FORGOTTEN } = require('../src/conversation');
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
  return createHandler(settings, generate, memory);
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
    id: '10', channelId, guildId: 'server', client: { user: bot },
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
  const handle = createHandler({ ...config, users: new Set(['1']) }, generate);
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
  msg.history.set('3', message({ content: '<@99> $forget$' }));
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

test('memory explanations and forgetting work locally, even when the API cannot reply', async () => {
  const generate = test.mock.fn();
  const handle = handler(generate);
  const info = message({ content: '<@99> $memory$' });
  await memory.save(info, '5', 'Question', 'Response');
  await handle(info);
  assert.equal(info.replies[0].content, MEMORY);
  assert.match(MEMORY, /30 days/);
  const forget = message({ content: '<@99> $forget$' });
  await handle(forget);
  assert.equal(forget.replies[0].content, FORGOTTEN);
  assert.deepEqual(memory.recall(info, ''), []);
  assert.equal(generate.mock.callCount(), 0);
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
  assert.deepEqual(msg.replies, [{ content: HELP }]);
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
    else await handle(message({ id: '11', content: '<@99> $forget$' }));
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
