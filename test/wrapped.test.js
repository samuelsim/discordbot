'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelMemory, RETENTION } = require('../src/memory');
const { wrapped } = require('../src/wrapped');

const DAY = 86_400_000;
const now = Date.UTC(2026, 9, 15, 12);
const requester = { roomId: 'discord/room' };

function fixture(t) {
  let clock = now;
  const memory = new ChannelMemory(':memory:', async rows => rows.map(() => 'private note'), () => clock);
  t.after(() => memory.close());
  let id = 0;
  async function save(userId, daysAgo = 0, roomId = requester.roomId, isReply = false) {
    const message = {
      roomId, id: 'question-' + ++id, author: { id: userId, username: 'same private name' },
      createdTimestamp: clock - daysAgo * DAY, reference: isReply ? { messageId: 'private target' } : null,
    };
    await memory.save(message, 'answer-' + id, 'private text', 'https://private.invalid/');
    return message;
  }
  return { memory, save, advance: ms => { clock += ms; } };
}

test('wrapped separates rooms and counts members by account without identifying them', async t => {
  const { memory, save } = fixture(t);
  await save('userA', 2);
  await save('userA', 2);
  await save('userB', 2);
  await save('userB', 0, requester.roomId, true);
  await save('userC', 0, 'telegram/room');
  const result = wrapped(memory, requester);
  assert.match(result, /4 saved exchanges with 2 people/);
  assert.match(result, /2 active days \(UTC\) · 1 day with multiple speakers/);
  assert.match(result, /1 exchange started as a reply/);
  assert.doesNotMatch(result, /private|userA|userB|userC|telegram|discord|https:|answer-|question-/);
  assert.match(wrapped(memory, requester, new Set(['userA'])), /2 saved exchanges with 1 person/);
  assert.match(wrapped(memory, requester, new Set()), /no saved exchanges/);
});

test('reports only the current 30-day window without writing a snapshot or refreshing retention', async t => {
  const { memory, save, advance } = fixture(t);
  assert.match(wrapped(memory, requester), /no saved exchanges/);
  await save('userA', 29);
  await save('userB', -2);
  assert.match(wrapped(memory, requester), /1 saved exchange with 1 person/);
  advance(RETENTION - 29 * DAY);
  const changes = () => memory.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  assert.match(wrapped(memory, requester), /no saved exchanges/);
  assert.equal(changes(), before);
});

test('a condensed exchange counts once and forgotten records immediately disappear', async t => {
  const { memory, save } = fixture(t);
  const first = await save('first');
  for (let i = 0; i < 31; i++) await save('second');
  const report = wrapped(memory, requester);
  assert.match(report, /32 saved exchanges with 2 people/);
  assert.match(report, /8 exchanges are now in short notes/);
  assert.doesNotMatch(report, /private note/);
  memory.forgetSelected(first, [first.id]);
  assert.match(wrapped(memory, requester), /31 saved exchanges with 1 person/);
  assert.match(wrapped(memory, requester), /7 exchanges are now in short notes/);
});
