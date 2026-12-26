'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ChannelMemory, RECENT, BATCH } = require('../src/memory');

const start = Date.UTC(2026, 0, 1);
const month = 30 * 24 * 60 * 60 * 1000;
const firstBatch = RECENT + BATCH;
const alex = { id: 'speaker-a', username: 'Alex' };
const sam = { id: 'speaker-b', username: 'Sam' };

function message(id, author = alex, channelId = 'general') {
  return { id, author, channelId, guildId: 'server', client: { user: { id: 'kirara' } } };
}

function openMemory(t, summarize, now = () => start) {
  const memory = new ChannelMemory(':memory:', summarize, now);
  t.after(() => memory.close());
  return memory;
}

function forgetAll(memory, msg) {
  return memory.forgetSelected(msg, memory.own(msg).map(row => row.questionId));
}

async function fill(memory, count = firstBatch) {
  for (let i = 1; i <= count; i++) {
    await memory.save(message('q' + i), 'a' + i, 'Question ' + i, 'Answer ' + i);
  }
}

test('SQLite persists recent exchanges and searchable speaker notes across restarts', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'kirara-memory-test-'));
  const path = join(folder, 'synthetic.sqlite');
  const summarize = t.mock.fn(async rows => rows.map((_, i) => i ? '' : 'Prefers cardamom tea'));
  let now = start;
  const open = () => new ChannelMemory(path, summarize, () => now);
  let memory = open();
  t.after(() => {
    memory.close();
    rmSync(path, { force: true });
    rmdirSync(folder);
  });
  await fill(memory);
  assert.equal(summarize.mock.callCount(), 1);
  const [batch] = summarize.mock.calls[0].arguments;
  assert.equal(batch.length, BATCH);
  assert.deepEqual(batch[0], { question: 'Question 1', answer: 'Answer 1' });
  memory.close();
  memory = open();

  const ask = message('next', sam);
  const recent = memory.recall(ask, '');
  assert.equal(recent.length, RECENT);
  assert.equal(recent[0].answer, 'Answer ' + (BATCH + 1));
  const matched = memory.recall(ask, 'CARDAMOM?');
  assert.equal(matched.length, RECENT + 1);
  assert.equal(matched[0].question, 'Prefers cardamom tea');
  assert.equal(matched[0].answer, null);
  assert.equal(matched[0].userId, alex.id);
  assert.equal(memory.recall(message('next', sam, 'elsewhere'), 'cardamom').length, 0);
  assert.deepEqual(memory.recall(ask, 'cardamom', new Set([sam.id])), []);
  ask.reference = { messageId: 'a1' };
  assert.equal(memory.recall(ask, '')[0].questionId, 'q1');
  assert.equal(memory.recall(ask, 'cardamom').length, RECENT + 1);

  memory.close();
  now += month;
  memory = open();
  assert.deepEqual(memory.recall(ask, 'cardamom'), []);
});

test('notes and cached turns expire exactly 30 days after each original message', async t => {
  let now = start;
  const memory = openMemory(t, async rows => rows.map(() => 'Oolong'), () => now);
  const ask = message('next', sam);
  await memory.save(message('first'), 'reply', 'First question', 'First answer');
  now += 1000;
  await fill(memory, firstBatch - 1);
  now = start + month - 1;
  assert.equal(memory.recall(ask, 'oolong').length, firstBatch);
  now++;
  const remaining = memory.recall(ask, 'oolong');
  assert.equal(remaining.length, firstBatch - 1);
  assert.ok(remaining.every(row => row.questionId !== 'first'));
  now += 1000;
  assert.deepEqual(memory.recall(ask, 'oolong'), []);
  await memory.save({ ...ask, createdTimestamp: start }, 'late', 'Expired question', 'Late reply');
  assert.deepEqual(memory.recall(ask, ''), []);
});

test('forgetting removes only the requesting account’s turns in the current channel', async t => {
  const marker = 'privatepurplepruneword';
  const memory = openMemory(t, async rows => rows.map((_, i) => i ? 'Jasmine' : 'Jasmine ' + marker));
  // A logical deletion alone can leave old search terms in FTS5 index pages.
  const indexed = () => memory.db.prepare(
    'SELECT count(*) AS found FROM search_data WHERE instr(block, CAST(? AS BLOB)) > 0'
  ).get(marker).found;
  await fill(memory);
  assert.ok(indexed() > 0);
  const namesake = { ...sam, username: alex.username };
  await memory.save(message('other', namesake), 'reply', 'My own preference', 'Yes');
  await memory.save(message('away', alex, 'games'), 'away-answer', 'Different channel', 'Yes');
  const ask = message('next');
  assert.equal(memory.recall(ask, 'jasmine').length, firstBatch + 1);
  forgetAll(memory, ask);
  assert.equal(indexed(), 0);
  assert.deepEqual(memory.recall(ask, 'jasmine').map(row => row.userId), [sam.id]);
  assert.equal(memory.recall(message('next', alex, 'games'), '')[0].questionId, 'away');
  assert.deepEqual(memory.recall({ ...ask, guildId: 'another-server' }, ''), []);
});

test('deletions during compaction stay deleted, including when recalled by reply ID', async t => {
  const pending = Promise.withResolvers();
  const memory = openMemory(t, () => pending.promise);
  await memory.save(message('secret', sam), 'a-secret', 'Temporary question', 'Temporary reply');
  await fill(memory, firstBatch - 2);
  const saving = memory.save(message('last'), 'a-last', 'Last question', 'Last answer');
  forgetAll(memory, message('next', sam));
  memory.remove(message('a1'));
  assert.equal(memory.forgetSelected(message('next'), ['q3']), 1);
  pending.resolve(Array(BATCH).fill('Peppermint'));
  await saving;
  memory.remove(message('q2'));
  const ask = { ...message('next', sam), reference: { messageId: 'a-secret' } };
  const rows = memory.recall(ask, 'peppermint');
  assert.equal(rows.length, firstBatch - 4);
  assert.ok(rows.every(row => !['secret', 'q1', 'q2', 'q3'].includes(row.questionId)));
  assert.equal(rows[0].questionId, 'q4');
});

test('own selects matching notes, questions and answers by topic or reply ID, newest first', async t => {
  const memory = openMemory(t, async rows => rows.map((_, i) => i ? '' : 'Enjoys café–racer bikes.'));
  await fill(memory);
  const ask = message('next');
  await memory.save(message('bike'), 'reply', 'What should I try?', 'A CAFÉ racer!');
  await memory.save(message('coffee'), 'cup', 'My café preferences', 'Coffee.');
  await memory.save(message('elsewhere', alex, 'games'), 'away', 'Café racer', 'Yes');
  await memory.save(message('namesake', { ...sam, username: alex.username }), 'other', 'Café racer', 'Yes');
  const ids = opts => memory.own(ask, opts).map(row => row.questionId);
  const query = 'What did I say about my Cafe\u0301 racer?';
  assert.deepEqual(ids({ query }), ['bike', 'q1']);
  assert.deepEqual(ids({ query, limit: 1 }), ['bike']);
  assert.deepEqual(ids({ limit: 2 }), ['coffee', 'bike']);
  assert.deepEqual(ids({ targetId: 'a1' }), ['q1']);
  assert.deepEqual(ids({ targetId: 'bike', query }), ['bike']);
  assert.deepEqual(ids({ targetId: 'other' }), []);
  assert.deepEqual(ids({ targetId: 'away' }), []);
  assert.deepEqual(ids({ query: '.*' }), []);
  assert.deepEqual(ids({ query: 'my messages' }), []);
  assert.deepEqual(ids({ limit: 0 }), []);
});

test('selective forgetting checks ownership and channel, invalidates both indexes and counts only live turns', async t => {
  let now = start;
  const memory = openMemory(t, async rows => rows.map((_, i) => i ? '' : 'Marzipan'), () => now);
  await fill(memory);
  const ask = message('next');
  await memory.save(message('other', sam), 'reply', 'Different person', 'Yes');
  await memory.save(message('away', alex, 'games'), 'away-answer', 'Other room', 'Yes');
  assert.equal(memory.recall(ask, 'marzipan').length, RECENT + 2);
  assert.equal(memory.forgetSelected(ask, []), 0);
  assert.equal(memory.forgetSelected(ask, ['other', 'away', 'missing', 'a1']), 0);
  assert.equal(memory.own(ask).length, RECENT + 1);
  assert.equal(memory.forgetSelected(ask, ['q1', 'q1', 'q9', 'other', 'away']), 2);
  assert.equal(memory.forgetSelected(ask, ['q1', 'q9']), 0);
  assert.deepEqual(memory.recall(ask, 'marzipan').filter(row => ['q1', 'q9'].includes(row.questionId)), []);
  assert.equal(memory.db.prepare("SELECT count(*) AS n FROM search WHERE search MATCH 'marzipan'").get().n, 0);
  assert.equal(forgetAll(memory, ask), RECENT - 1);
  assert.equal(forgetAll(memory, ask), 0);
  assert.equal(memory.own(message('next', sam)).length, 1);
  assert.equal(memory.own(message('next', alex, 'games')).length, 1);
  now += month;
  assert.equal(memory.forgetSelected(message('next', sam), ['other']), 0);
  assert.deepEqual(memory.own(message('next', alex, 'games')), []);
});

test('a failed summary falls back to short question excerpts without retrying or logging content', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const summarize = t.mock.fn(async () => { throw new Error('Private failure details'); });
  const memory = openMemory(t, summarize);
  await memory.save(message('first'), 'reply', 'Saffron ' + '😺'.repeat(250), 'Private answer');
  await fill(memory, firstBatch - 1);
  const [note] = memory.recall(message('next', sam), 'saffron');
  assert.equal(summarize.mock.callCount(), 1);
  assert.match(note.question, /^Saffron/);
  assert.ok(note.question.length <= 320 && note.question.isWellFormed());
  assert.equal(note.answer, null);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /Private|Saffron/);
});
