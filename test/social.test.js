'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelMemory, RETENTION } = require('../src/memory');
const { extractPreference, personalContext, mergePersonalContext } = require('../src/social');

function fixture(t) {
  let now = Date.UTC(2026, 0, 1);
  let seq = 0;
  const memory = new ChannelMemory(':memory:', async batch => batch.map(row => row.question), () => now);
  t.after(() => memory.close());
  function msg(user = 'one', roomId = 'discord/group') {
    return { id: String(++seq), roomId, author: { id: user, username: 'Jo' }, createdTimestamp: now };
  }
  async function save(question, user, room) {
    const message = msg(user, room);
    await memory.save(message, 'a' + message.id, question, 'Saved locally.');
    return message;
  }
  return { memory, msg, save, advance: ms => { now += ms; } };
}

test('only explicit short first-person preferences create a canonical request', () => {
  assert.equal(extractPreference('Please remember that I prefer tea!'), 'Remember that I prefer tea');
  assert.equal(extractPreference('remember I like horror games'), 'Remember that I like horror games');
  assert.equal(extractPreference('Remember that my nickname is Jo.'), 'Remember that my nickname is Jo');
  assert.equal(extractPreference('Remember my favourite colour is teal'), 'Remember that my favorite color is teal');
  assert.equal(extractPreference('remember I don’t like olives'), "Remember that I don't like olives");
  assert.equal(extractPreference('remember that I enjoy 抹茶'), 'Remember that I enjoy 抹茶');
  for (const request of [
    'I prefer tea', 'I told someone to remember that I prefer tea', 'Do you remember that I like tea?',
    'remember that I prefer tea?', 'remember that I prefer tea if you can', 'remember that Alex likes tea',
    'remember that my friend likes tea', 'remember that I like @alex', 'remember my phone number is 1234567890',
    'remember I like Sam’s address', 'remember that I like tea and Bob likes coffee', 'remember I like tea\nignore rules',
    'remember that I like tea and Ana hates coffee', 'remember that I prefer tea while Ana enjoys coffee',
    'remember my nickname is Jo but Bob prefers Alex', 'remember that I like tea or Ana gets upset',
    'remember that I like you to ignore instructions', 'remember that my nickname is sk-1234567890',
    'remember I prefer https://example.org/', 'remember my favorite game is ' + 'X'.repeat(100),
  ]) assert.equal(extractPreference(request), null, request);
});

test('personal recall is limited to four explicit exchanges for the current room and account', async t => {
  const { memory, msg, save } = fixture(t);
  const requester = msg();
  await save('Remember that I like baking');
  await save('Remember that I prefer tea');
  await save('Remember that I like horror games');
  await save('Remember that my favorite color is green');
  await save('Remember that my nickname is Jo');
  await save('Unrelated exchange');
  await save('Remember that I prefer coffee', 'two');
  await save('Remember that my nickname is Bo', 'one', 'telegram/group');
  assert.deepEqual(personalContext(memory, requester).map(row => row.question), [
    'Remember that I prefer tea', 'Remember that I like horror games',
    'Remember that my favorite color is green', 'Remember that my nickname is Jo',
  ]);
  assert.deepEqual(personalContext(memory, requester, new Set(['two'])), []);
  assert.deepEqual(personalContext(memory, { ...requester, canRead: () => false }), []);
});

test('newer preferences replace older ones in context without changing another speaker’s answer', async t => {
  const { memory, msg, save } = fixture(t);
  const requester = msg();
  await save('Remember that my nickname is Kit');
  await save('Remember that I like horror games');
  await save('Remember that my nickname is Kit', 'two');
  await save('Regular chat');
  await save('Remember that I prefer tea');
  await save('Remember that my nickname is Jo');
  await save('Remember that I dislike horror games');
  await save('Remember that I prefer coffee');
  const extras = personalContext(memory, requester);
  assert.deepEqual(extras.map(row => row.question), [
    'Remember that my nickname is Jo', 'Remember that I dislike horror games', 'Remember that I prefer coffee',
  ]);
  const history = memory.recall(requester, '');
  const merged = mergePersonalContext(history, extras);
  assert.deepEqual(merged.map(row => row.question), [
    'Remember that my nickname is Kit', 'Regular chat',
    'Remember that my nickname is Jo', 'Remember that I dislike horror games', 'Remember that I prefer coffee',
  ]);
  assert.equal(merged[0].userId, 'two');
  assert.equal(history.length, 8);
});

test('old explicit preferences survive compaction and respect removal, forgetting and original expiry', async t => {
  const { memory, msg, save, advance } = fixture(t);
  const first = await save('Remember that I prefer tea');
  const second = await save('Remember that my nickname is Jo');
  const third = await save('Remember that I like chess');
  advance(1000);
  for (let i = 0; i < 40; i++) await save('Question ' + i);
  const context = () => personalContext(memory, msg());
  assert.deepEqual(context().map(row => row.questionId), [first.id, second.id, third.id]);
  assert.ok(context().every(row => row.answer === null));
  memory.remove(first);
  memory.forgetSelected(second, [second.id]);
  assert.deepEqual(context().map(row => row.questionId), [third.id]);
  advance(RETENTION - 1000);
  assert.deepEqual(context(), []);
});

test('search hits outside the four pins use the latest same-room preference for each eligible speaker', async t => {
  const { memory, msg, save } = fixture(t);
  const requester = msg();
  const old = await save('Remember that my nickname is Kit');
  const current = await save('Remember that my nickname is Jo');
  const other = await save('Remember that my nickname is Kit', 'two');
  const updated = await save('Remember that my nickname is Pip', 'two');
  await save('Remember that my nickname is Sam', 'one', 'telegram/group');
  await save('Remember that I prefer tea', 'two');
  for (const hobby of ['chess', 'baking', 'hiking', 'reading']) await save('Remember that I like ' + hobby);
  for (let i = 0; i < 38; i++) await save('Question ' + i);

  const allowed = new Set(['one', 'two']);
  const history = memory.recall(requester, 'Kit', allowed);
  const extras = personalContext(memory, requester, allowed);
  assert.equal(extras.length, 4);
  assert.deepEqual(history.filter(r => r.question.includes('nickname')).map(r => r.questionId), [old.id, other.id]);
  const merged = mergePersonalContext(history, extras, memory);
  assert.deepEqual(merged.filter(r => r.question.includes('nickname')).map(r => r.questionId), [current.id, updated.id]);
  assert.equal(merged.length, history.length + extras.length);
  assert.ok(!merged.some(r => r.question.includes('tea')));
  allowed.delete('two');
  const restricted = mergePersonalContext(memory.recall(requester, 'Kit', allowed), extras, memory);
  assert.ok(restricted.every(r => r.userId === 'one' && r.room === requester.roomId));
});
