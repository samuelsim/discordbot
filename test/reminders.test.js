'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Reminders } = require('../src/reminders');

const MINUTE = 60_000;
const TASK = 'remind me in 20 minutes to feed my cat';

function fixture(t, send) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const db = new DatabaseSync(':memory:');
  const sent = [];
  let now = 1_800_000_000_000;
  let seq = 0;
  const start = () => new Reminders(db, send ?? (row => sent.push({ ...row })), () => now);
  let reminders = start();
  t.after(() => { reminders.close(); db.close(); });
  const msg = (content = TASK, extra) => ({
    platform: 'discord', roomId: 'bot/guild/room', channelId: 'room', id: 'q' + ++seq,
    author: { id: 'alice' }, content, canRead: () => true, ...extra,
  });
  return {
    db, sent, msg, reminders, ask: (content, extra) => reminders.request(msg(content, extra)),
    advance: ms => { now += ms; },
    restart() { reminders.close(); reminders = start(); },
    async poll() {
      t.mock.timers.tick(10_000);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('only explicit self-reminders in authorized Discord rooms schedule tasks', t => {
  const { ask, db } = fixture(t);
  assert.equal(ask(TASK, { platform: 'telegram' }), null);
  assert.equal(ask(TASK, { authorized: () => false }), null);
  assert.match(ask(TASK, { canRead: () => false }).text, /permission/);
  assert.equal(ask('Tell me about reminders'), null);
  assert.equal(ask('Remind me what I said yesterday'), null);
  assert.equal(ask('Do not ' + TASK), null);
  for (const text of ['remind Tom in 2 hours to eat', 'remind me in 0 minutes to stretch',
    'remind me in 31 days to stretch', 'remind me in 1 day', 'remind me every 5 minutes to eat']) {
    assert.match(ask(text).text, /Try/);
  }
  for (const task of ['@everyone', '＠here', '<@123>', '<#123>', 'https://example.com',
    '[hello](bad)', 'discord.gg/test', 'example.org', 'x'.repeat(401)]) {
    assert.match(ask('remind me in 1 hour to ' + task).text, /Try/);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM reminders').get().n, 0);
});

test('deduplicated requests survive restart, then deliver once to the original message', async t => {
  const { reminders, msg, sent, advance, poll, restart, db } = fixture(t);
  const original = msg();
  const reply = reminders.request(original);
  assert.match(reply.text, /#1.*<t:1800001200:f>/);
  assert.doesNotMatch(reply.text, /feed my cat/);
  assert.match(reminders.request(original).text, /already/);
  reply.sent('confirmation');
  advance(19 * MINUTE);
  await poll();
  assert.equal(sent.length, 0);
  advance(31 * MINUTE);
  restart();
  await poll();
  await poll();
  assert.deepEqual(sent, [{
    roomId: original.roomId, channelId: 'room', questionId: original.id, userId: 'alice', text: 'feed my cat',
  }]);
  assert.equal(db.prepare('SELECT count(*) n FROM reminders').get().n, 0);
});

test('listing and cancelling are scoped to the speaker and room, with stable numbers and no task history', t => {
  const { ask } = fixture(t);
  const bob = { author: { id: 'bob' } };
  const other = { roomId: 'other', channelId: 'other' };
  ask(TASK);
  ask('Please remind me in 2m to call Pat');
  ask(TASK, bob);
  ask(TASK, other);
  const list = ask('show my reminders').text;
  assert.match(list, /#2.*\n#1/);
  assert.doesNotMatch(list, /Pat|cat|#3|#4/);
  assert.match(ask('show my reminders', { canRead: () => false }).text, /permission/);
  assert.match(ask('cancel reminder 2', bob).text, /no matching/);
  assert.match(ask('cancel reminder 2', other).text, /no matching/);
  assert.match(ask('cancel reminder 2').text, /Cancelled 1/);
  assert.doesNotMatch(ask('show my reminders').text, /#2/);
  assert.match(ask('cancel my reminders').text, /Cancelled 1/);
  assert.match(ask('show my reminders').text, /no matching/);
  assert.match(ask('show my reminders', bob).text, /#3/);
  assert.match(ask('show my reminders', other).text, /#4/);
});

test('a deletion, edit or withdrawal removes pending reminders without resurrection by a late callback', async t => {
  const { reminders, msg, ask, sent, advance, poll } = fixture(t);
  const original = msg();
  const late = reminders.request(original);
  assert.equal(reminders.remove({ ...original, roomId: 'other' }), 0);
  assert.equal(reminders.remove(original), 1);
  ask(TASK).sent('reply');
  late.sent('late');
  assert.equal(reminders.remove({ roomId: original.roomId, id: 'reply' }), 1);
  ask(TASK);
  assert.equal(reminders.revoke(original), 1);
  advance(20 * MINUTE);
  await poll();
  assert.equal(sent.length, 0);
});

test('restart drops stale requests and preserves a reminder at the 30-day boundary', async t => {
  const { ask, sent, advance, restart, poll } = fixture(t);
  ask(TASK);
  ask('remind me in 30 days to check in');
  advance(81 * MINUTE);
  restart();
  await poll();
  assert.doesNotMatch(ask('show my reminders').text, /#1/);
  advance((30 * 1440 - 81) * MINUTE);
  await poll();
  assert.deepEqual(sent.map(row => row.text), ['check in']);
});

test('slow or failed sends never overlap or retry and shutdown leaves queued work for restart', async t => {
  const pending = Promise.withResolvers();
  const calls = [];
  const { ask, reminders, advance, poll, restart } = fixture(t, async row => {
    calls.push(row.questionId);
    if (calls.length === 1) await pending.promise;
  });
  ask(TASK);
  ask(TASK);
  advance(20 * MINUTE);
  await poll();
  await poll();
  assert.deepEqual(calls, ['q1']);
  reminders.close();
  pending.reject(new Error('synthetic transport failure'));
  await poll();
  assert.deepEqual(calls, ['q1']);
  restart();
  await poll();
  await poll();
  assert.deepEqual(calls, ['q1', 'q2']);
});

test('an in-flight permission check can be cancelled only by the requester or source deletion', async t => {
  const pending = Promise.withResolvers();
  let signal;
  const { ask, reminders, advance, poll } = fixture(t, (_, current) => {
    signal = current;
    return pending.promise;
  });
  ask(TASK);
  advance(20 * MINUTE);
  await poll();
  ask('cancel reminder 1', { author: { id: 'bob' } });
  ask('cancel my reminders', { roomId: 'elsewhere' });
  assert.equal(signal.aborted, false);
  assert.match(ask('cancel reminder 1').text, /Cancelled 1/);
  assert.equal(signal.aborted, true);
  assert.equal(reminders.remove({ roomId: 'bot/guild/room', id: 'q1' }), 0);
  pending.resolve();
});
