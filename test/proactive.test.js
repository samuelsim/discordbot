'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProactive } = require('../src/proactive');

function setup(t, answer = async () => 'I can bring cookies!') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const decide = t.mock.fn(answer);
  const bot = createProactive({ decide, quietMs: 20, maxAgeMs: 180, cooldownMs: 900 });
  t.after(() => bot.stop());
  const replies = [];
  let id = 0;
  function say(username, extra = {}) {
    const msg = {
      id: String(++id), roomId: 'room', author: { id: 'id-' + username, username },
      content: 'Hello from ' + username, createdTimestamp: Date.now(), eligible: () => true,
      reply: async payload => { replies.push([msg.id, payload]); }, ...extra,
    };
    bot.observe(msg);
    return msg;
  }
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { bot, decide, say, tick, replies };
}

test('waits for two speakers and a quiet interval, then replies once to the latest speaker', async t => {
  const { say, tick, decide, replies } = setup(t);
  say('Alex');
  say('Alex');
  await tick(25);
  assert.equal(decide.mock.callCount(), 0);
  say('Kim');
  await tick(19);
  const latest = say('Alex');
  await tick(19);
  assert.equal(decide.mock.callCount(), 0);
  await tick(1);
  assert.deepEqual(replies, [[latest.id, { content: 'I can bring cookies!' }]]);
  const { userId, conversation } = decide.mock.calls[0].arguments[0];
  assert.equal(userId, 'id-Alex');
  assert.deepEqual(conversation.at(-2), { speaker: 'Kim', text: 'Hello from Kim' });
  say('Alex');
  say('Kim');
  await tick(20);
  assert.equal(decide.mock.callCount(), 1);
});

test('keeps only a short burst, isolates rooms and ignores ineligible speakers', async t => {
  const { say, tick, decide } = setup(t);
  say('Outsider', { roomId: 'other' });
  say('Alex');
  say('Kim', { eligible: () => false });
  await tick(25);
  assert.equal(decide.mock.callCount(), 0);
  for (let i = 0; i < 10; i++) say(i % 2 ? 'Kim' : 'Alex', { content: String(i) });
  await tick(20);
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(decide.mock.calls[0].arguments[0].conversation.map(m => m.text),
    ['2', '3', '4', '5', '6', '7', '8', '9']);
});

for (const reason of ['removed', 'newer', 'revoked', 'cleared', 'expired', 'stopped']) {
  test('suppresses a pending suggestion when context is ' + reason, async t => {
    const pending = Promise.withResolvers();
    const { bot, say, tick, replies, decide } = setup(t, () => pending.promise);
    let eligible = true;
    const first = say('Alex', { eligible: () => eligible });
    say('Kim');
    await tick(20);
    const { signal } = decide.mock.calls[0].arguments[0];
    if (reason === 'removed') bot.remove(first);
    if (reason === 'newer') say('Kim');
    if (reason === 'revoked') eligible = false;
    if (reason === 'cleared') bot.clear(first.roomId);
    if (reason === 'expired') await tick(160);
    if (reason === 'stopped') bot.stop();
    if (reason !== 'revoked') assert.equal(signal.aborted, true);
    pending.resolve('Late reply');
    await tick(1);
    assert.deepEqual(replies, []);
  });
}

test('deleted, expired or disabled messages cannot start a decision', async t => {
  const { bot, say, tick, decide } = setup(t);
  const first = say('Kim');
  say('Alex');
  bot.remove(first);
  await tick(25);
  say('Kim', { createdTimestamp: Date.now() - 181 });
  say('Alex');
  await tick(25);
  bot.stop();
  say('Kim');
  say('Alex');
  await tick(25);
  assert.equal(decide.mock.callCount(), 0);
});

test('skips and API failures still consume a full cooldown', async t => {
  let call = 0;
  const { say, tick, decide, replies } = setup(t, async () => {
    if (++call === 1) return null;
    throw new Error('provider failure');
  });
  for (let i = 1; i <= 2; i++) {
    say('Kim');
    say('Alex');
    await tick(20);
    say('Alex');
    say('Kim');
    await tick(900);
    assert.equal(decide.mock.callCount(), i);
  }
  assert.deepEqual(replies, []);
});

test('does not post links, pings, commands, oversized or empty suggestions', async t => {
  const suggestions = ['@everyone', '<@1>', '＠here', 'https://example.org', 'discord.gg/cat', '/ban',
    '[chat](evil)', 'x'.repeat(281), '    '];
  let index = 0;
  const { say, tick, replies } = setup(t, async () => suggestions[index++]);
  for (const _ of suggestions) {
    say('Alex');
    say('Kim');
    await tick(20);
    await tick(900);
  }
  assert.equal(index, suggestions.length);
  assert.deepEqual(replies, []);
});

test('new messages or opt-out during a delayed read stop the remaining lookups', async t => {
  const { bot, say, tick, decide } = setup(t);
  const delayed = Promise.withResolvers();
  const next = t.mock.fn(async () => 'more chat');
  say('Alex', { content: '', readText: () => delayed.promise });
  say('Kim', { content: '', readText: next });
  await tick(20);
  bot.clear('room');
  delayed.resolve('tea or coffee');
  await tick(1);
  assert.equal(next.mock.callCount(), 0);
  assert.equal(decide.mock.callCount(), 0);
});

test('Discord waits for moderator approval, each speaker’s consent and quiet before fetching text', async t => {
  const { discordHandler } = require('../src/adapters/discord');
  const { createKirara } = require('../src/core');
  const { createParticipation } = require('../src/participation');
  const { Collection } = require('discord.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const decide = t.mock.fn(async () => 'Maybe try an earlier train!');
  const core = createKirara({ participation: createParticipation({ decide }) });
  t.after(() => core.stop());
  const receive = discordHandler({ channels: new Set(['room']), channelContext: true }, core);
  const items = new Map();
  const fetch = t.mock.fn(async ({ message }) => items.get(message));
  const reply = t.mock.fn(async () => ({ id: 'post' }));
  async function send(user, content, direct = false) {
    const id = String(items.size + 1);
    const event = {
      id, guildId: 'g', channelId: 'room', channel: { messages: { fetch } }, createdTimestamp: Date.now(),
      author: { id: user, username: user }, client: { user: { id: '9' } },
      mentions: { users: new Map(direct ? [['9', {}]] : []) }, attachments: new Collection(),
      member: { permissionsIn: () => ({ has: () => true }) }, reply, content: direct ? '<@9> ' + content : '',
    };
    items.set(id, { ...event, content });
    await receive(event);
  }
  await send('A', 'private text');
  await send('B', 'more private text');
  await send('A', 'enable proactive replies', true);
  await send('A', 'opt in to proactive replies', true);
  await send('B', 'opt in to proactive replies', true);
  await send('A', 'Running late');
  await send('B', 'Could take the train');
  assert.equal(fetch.mock.callCount(), 0);
  t.mock.timers.tick(20_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(decide.mock.calls[0].arguments[0].conversation.map(m => m.text), ['Running late', 'Could take the train']);
  assert.equal(reply.mock.calls.at(-1).arguments[0].content, 'Maybe try an earlier train!');
});
