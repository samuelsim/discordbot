'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createKirara } = require('../src/core');
const { ChannelMemory } = require('../src/memory');

function request(platform, text, id, roomId = platform + '/room') {
  const replies = [];
  return {
    id: roomId + '/' + id, roomId, platform, content: text, createdTimestamp: Date.now(),
    author: { id: platform + '/user', username: 'Alex' }, canRead: () => true, replies,
    async reply({ content }) {
      replies.push(content);
      return { id: this.id + '/answer', async edit(update) { replies.push(update.content); } };
    },
  };
}

test('shared core runs without a platform client and isolates identical names in different apps', async t => {
  const memory = new ChannelMemory(':memory:', async () => []);
  t.after(() => memory.close());
  const generate = t.mock.fn(async () => ({ text: 'Welcome!' }));
  const receive = createKirara({ generate, memory });
  const first = request('one', 'Private preference', '1');
  const other = request('two', 'Who am I?', '1');
  await receive(first);
  await receive(other);
  assert.equal(other.replies.at(-1), 'Welcome!');
  const args = generate.mock.calls[1].arguments[0];
  assert.equal(args.platform, 'two');
  assert.equal(args.input.length, 1);
  assert.equal(args.readChannel, undefined);
  await receive(request('one', 'Again', '2'));
  assert.equal(generate.mock.calls[2].arguments[0].input.length, 3);
});

test('direct preferences survive lossy summaries but disappear on explicit forgetting', async t => {
  const memory = new ChannelMemory(':memory:', async batch => batch.map((_, i) => i === 1 ? 'Remember that I like fakes' : ''));
  t.after(() => memory.close());
  const generate = t.mock.fn(async () => ({ text: 'Hello' }));
  const receive = createKirara({ memory, generate });
  const ask = (text, id) => request('friends', text, id);
  const first = ask('Remember that my nickname is Jo!', 1);
  await receive(first);
  assert.match(first.replies[0], /30 days/);
  assert.equal(generate.mock.callCount(), 0);
  for (let i = 2; i <= 32; i++) await memory.save(ask('story', i), 'a' + i, 'ordinary story', 'response');
  await receive(ask('Hello again', 33));
  const context = JSON.stringify(generate.mock.calls[0].arguments[0].input);
  assert.match(context, /nickname is Jo/);
  assert.doesNotMatch(context, /like fakes/);
  await receive(ask('forget my nickname', 34));
  await receive(ask('yes, forget it', 35));
  assert.deepEqual(memory.own(first, { targetId: first.id }), []);
  await receive(ask('Hello again', 36));
  assert.doesNotMatch(JSON.stringify(generate.mock.calls[1].arguments[0].input), /nickname is Jo/);
});

test('recaps use current chat without saving it or supplying tools, and respect permission changes', async t => {
  const memory = new ChannelMemory(':memory:', async () => []);
  t.after(() => memory.close());
  let permitted = true;
  const generate = t.mock.fn(async () => ({ text: 'Dinner Saturday.' }));
  const receive = createKirara({ memory, generate });
  const ask = id => ({ ...request('one', 'Catch me up', id), canRead: () => permitted,
    readChannel: async () => [{ author: 'Lee', text: 'Dinner Saturday' }] });
  const first = ask(1);
  await receive(first);
  assert.match(first.replies.at(-1), /Dinner/);
  assert.ok(generate.mock.calls[0].arguments[0].recap);
  assert.deepEqual(memory.own(first), []);
  generate.mock.mockImplementationOnce(async () => { permitted = false; return { text: 'SECRET' }; });
  const second = ask(2);
  await receive(second);
  assert.doesNotMatch(second.replies.at(-1), /SECRET/);
  await receive(ask(3));
  assert.equal(generate.mock.callCount(), 2);
});

test('Group Wrapped shares counts only in the requested room with history access', async t => {
  const memory = new ChannelMemory(':memory:', async () => []);
  t.after(() => memory.close());
  const generate = t.mock.fn();
  const receive = createKirara({ memory, generate });
  await memory.save(request('one', '', 'start'), 'answer', 'private text', 'hidden text');
  const msg = request('one', 'Show us our Group Wrapped!', 'ask');
  await receive(msg);
  assert.match(msg.replies[0], /1 saved exchange/);
  assert.doesNotMatch(msg.replies[0], /private|hidden|Alex/);
  msg.canRead = () => false;
  await receive(msg);
  assert.match(msg.replies[1], /permission/);
  assert.equal(generate.mock.callCount(), 0);
});

test('number games bypass the API and are cleared on revocation by the organizer', async t => {
  const generate = t.mock.fn();
  const memory = new ChannelMemory(':memory:', async () => []);
  t.after(() => memory.close());
  const receive = createKirara({ generate, memory });
  t.after(receive.stop);
  const starter = request('one', 'Start a number game', 1);
  await receive(starter);
  assert.match(starter.replies[0], /10 guesses/);
  receive.revoke(starter);
  const check = request('one', 'number game status', 2);
  await receive(check);
  assert.match(check.replies[0], /No number game/);
  assert.equal(generate.mock.callCount(), 0);
});

test('a reminder can be created, listed and cancelled in one room without OpenAI', async t => {
  const { Reminders } = require('../src/reminders');
  const memory = new ChannelMemory(':memory:', async () => []);
  const reminders = new Reminders(memory.db, t.mock.fn());
  const generate = t.mock.fn();
  const receive = createKirara({ memory, generate, reminders });
  t.after(() => { receive.stop(); memory.close(); });
  const ask = async (id, text) => {
    const msg = { ...request('discord', text, id), channelId: 'room' };
    await receive(msg);
    return msg.replies.at(-1);
  };
  assert.match(await ask(1, 'remind me in 2 hours to make tea'), /Reminder #1/);
  assert.match(await ask(2, 'show my reminders'), /#1/);
  assert.match(await ask(3, 'cancel reminder 1'), /Cancelled/);
  assert.equal(generate.mock.callCount(), 0);
});

test('forget my last message removes a preference during background summarization', async t => {
  const waiting = Promise.withResolvers();
  const memory = new ChannelMemory(':memory:', () => waiting.promise);
  t.after(() => memory.close());
  const receive = createKirara({ memory });
  for (let i = 0; i < 31; i++) await memory.save(request('one', 'q', i), 'a' + i, 'Story', 'Answer');
  const preference = request('one', 'Remember I prefer tea', 'newest');
  await receive(preference);
  const lookup = () => memory.own(preference, { targetId: preference.id });
  assert.equal(lookup().length, 1);
  await receive(request('one', 'forget my last message', 'forget'));
  assert.deepEqual(lookup(), []);
  waiting.resolve(Array(8).fill(''));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lookup(), []);
});

test('help describes only available chat features, with no model calls', async t => {
  const generate = t.mock.fn();
  const basic = request('plain', 'What can you do?', 'guide');
  await createKirara({ generate })(basic);
  assert.match(basic.replies[0], /30 days/);
  assert.doesNotMatch(basic.replies[0], /remind me|proactive/i);
  const full = request('full', 'help', 'guide');
  await createKirara({ generate, plans: {}, reminders: { request() {} } })(full);
  assert.match(full.replies[0], /Remind me/);
  assert.match(full.replies[0], /Start a plan/);
  assert.equal(generate.mock.callCount(), 0);
});
