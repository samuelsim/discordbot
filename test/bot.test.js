'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const { parseConfig } = require('../src/config');
const { createHandler, splitReply } = require('../src/bot');
const { THINKING, HELP } = require('../src/conversation');
const { FAILURE } = require('../src/errors');

const channelId = '1234567890123456789';
const bot = { id: '99', username: 'Kitty', bot: true };
const env = { CHANNEL_IDS: channelId, TOKEN: 'test', OPENAI_API_KEY: 'test' };
const config = parseConfig(env);
const image = { contentType: 'image/png', url: 'https://cdn.discordapp.com/test.png' };

test.beforeEach(t => t.mock.method(console, 'log', () => {}));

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
    mentions: { users: new Set([bot.id]) }, content: '<@99> Hello',
    attachments: new Collection(),
    edits, replies, fetches, history,
    channel: { messages: { async fetch(options) { fetches.push(options); return history; } } },
    async reply(payload) {
      replies.push(payload);
      return { async edit(update) { edits.push(update); } };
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

test('only forwards conversation participants, oldest first, with one copy of the current image', async () => {
  const msg = message({ content: '<@!99> Look', attachments: new Collection([['file', image]]) });
  msg.history.set('9', message({ author: bot, content: THINKING[0] }));
  msg.history.set('8', message({ author: { bot: true, id: '55' }, content: 'unrelated' }));
  msg.history.set('7', message({ author: bot, content: 'Hi' }));
  msg.history.set('6', message({ mentions: { users: new Set() }, content: 'private' }));
  msg.history.set('5', message({ author: { id: '2', username: 'Kim' }, content: '<@99> Hey' }));
  const generate = test.mock.fn(async () => ({ text: 'A kitten.' }));
  await createHandler(config, generate)(msg);
  const { input } = generate.mock.calls[0].arguments[0];
  assert.deepEqual(msg.fetches, [{ before: '10', limit: 10 }]);
  assert.deepEqual(input, [
    { role: 'user', content: [{ type: 'input_text', text: 'Kim: Hey' }] },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content: [
      { type: 'input_text', text: 'Alex: Look' },
      { type: 'input_image', image_url: image.url, detail: 'auto' },
    ] },
  ]);
  assert.deepEqual(msg.edits, [{ content: 'A kitten.' }]);
});

test('keeps previous speakers in their own channel', async () => {
  const generate = test.mock.fn(async () => ({ text: 'Hello' }));
  const handle = createHandler({ ...config, channels: new Set([channelId, 'other']) }, generate);
  await handle(message());
  await handle(message({ author: { id: '2', username: 'Kim' } }));
  await handle(message({ channelId: 'other', author: { id: '3', username: 'Jess' } }));
  const inputs = generate.mock.calls.map(call => JSON.stringify(call.arguments[0].input));
  assert.match(inputs[1], /Alex/);
  assert.doesNotMatch(inputs[2], /Alex|Kim/);
});

test('supports the legacy and new image commands with no history leak or hard-coded display name', async () => {
  const generate = test.mock.fn(async () => ({ image: Buffer.from('abc') }));
  const handle = createHandler(config, generate);
  for (const cmd of ['$dall-e$', '$image$']) {
    const msg = message({ content: '<@!99> ' + cmd + ' a planet' });
    await handle(msg);
    assert.equal(msg.fetches.length, 0);
    assert.equal(generate.mock.calls.at(-1).arguments[0].imagePrompt, 'a planet');
    assert.equal(msg.edits[0].files[0].name, 'kirara.png');
    assert.equal(msg.edits[0].content, null);
  }
});

test('bare mentions, non-image uploads and empty image commands cost nothing', async () => {
  const generate = test.mock.fn();
  const handle = createHandler(config, generate);
  for (const content of ['<@99>', '<@99> $image$']) {
    const msg = message({ content, attachments: new Collection([['x', { contentType: 'text/plain' }]]) });
    await handle(msg);
    assert.deepEqual(msg.replies, [{ content: HELP }]);
  }
  assert.equal(generate.mock.callCount(), 0);
});

test('ignores simultaneous requests by one user and unlocks after success', async () => {
  const generate = test.mock.fn(async () => ({ text: 'Hello' }));
  const handle = createHandler(config, generate);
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
  await createHandler(config, async () => ({ text }))(msg);
  assert.deepEqual([msg.edits[0].content, ...msg.replies.slice(1).map(item => item.content)], parts);
});

test('attaches very long answers instead of flooding a channel', async () => {
  const msg = message();
  const text = 'x'.repeat(8001);
  await createHandler(config, async () => ({ text }))(msg);
  assert.equal(msg.edits[0].files[0].attachment.toString(), text);
  assert.equal(msg.replies.length, 1);
});

test('replaces the pending message on error, hides secrets and unlocks the user', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const fail = new Error('sensitive information');
  fail.status = 500;
  const handle = createHandler(config, async () => { throw fail; });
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
    await createHandler(config, generate)(msg);
    assert.equal(generate.mock.callCount(), 1);
    assert.match(msg.edits[0].content, expected);
    assert.doesNotMatch(msg.edits[0].content, /private details|\$200/);
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private details/);
});

test('preserves a citation across a Discord split', () => {
  const link = '[example.org](<https://example.org/some/path>)';
  const parts = splitReply('a'.repeat(1980) + link);
  assert.equal(parts[1], link);
});
