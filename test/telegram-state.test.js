'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { TelegramState } = require('../src/telegram-state');

const alex = { roomId: 'telegram:42:-100:3', author: { id: 'telegram:42:1001' } };
const sam = { ...alex, author: { id: 'telegram:42:1002' } };
const other = { ...alex, roomId: 'telegram:42:-100:4' };

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'kirara-state-'));
  const file = join(folder, 'test.enc');
  const key = randomBytes(32).toString('base64');
  const states = [];
  t.after(() => {
    for (const state of states) state.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  function open() {
    const state = new TelegramState(file, key);
    states.push(state);
    return state;
  }
  return { open, file, folder, key };
}

test('Telegram consent is durable immediately and separate for each topic and user', t => {
  const { open, folder, file } = fixture(t);
  const state = open();
  assert.equal(state.db.prepare('PRAGMA temp_store').get().temp_store, 2);
  assert.equal(state.has(alex), false);
  state.grant(alex);
  const first = readFileSync(file);
  for (const marker of ['SQLite format', 'telegram_consent', alex.roomId, alex.author.id]) {
    assert.equal(first.includes(marker), false);
  }
  const snapshot = open();
  assert.equal(snapshot.has(alex), true);
  assert.equal(snapshot.has(sam), false);
  assert.equal(snapshot.has(other), false);
  snapshot.close();
  state.grant(alex);
  assert.equal(state.flush(), false);
  assert.deepEqual(readFileSync(file), first);
  state.grant(sam);
  state.grant(other);
  state.revoke(alex);
  const reopened = open();
  assert.equal(reopened.has(alex), false);
  assert.equal(reopened.has(sam), true);
  assert.equal(reopened.has(other), true);
  assert.deepEqual(readdirSync(folder), ['test.enc']);
});

test('shared tables survive encrypted checkpoints with a fresh nonce for changed state', t => {
  const { open, file, key } = fixture(t);
  const state = open();
  state.grant(alex);
  const before = readFileSync(file);
  state.db.exec('CREATE TABLE boards (detail TEXT)');
  assert.equal(state.flush(), true);
  const empty = readFileSync(file);
  assert.notDeepEqual(before.subarray(4, 16), empty.subarray(4, 16));
  state.db.prepare('INSERT INTO boards VALUES (?)').run('synthetic plan');
  state.close();
  const saved = readFileSync(file);
  assert.equal(saved.includes('synthetic plan'), false);
  assert.equal(saved.includes(Buffer.from(key, 'base64')), false);
  const restored = open();
  assert.equal(restored.db.prepare('SELECT detail FROM boards').get().detail, 'synthetic plan');
  assert.equal(restored.flush(), false);
  restored.db.exec('BEGIN; DELETE FROM boards');
  assert.throws(() => restored.flush(), /transaction/i);
  assert.deepEqual(readFileSync(file), saved);
  restored.db.exec('ROLLBACK');
});

test('invalid keys and unreadable snapshots fail closed without replacing existing data', t => {
  const { file, key, open } = fixture(t);
  const state = open();
  state.grant(alex);
  state.close();
  const original = readFileSync(file);
  for (const wrong of ['', undefined, 'not-base64', key + ' ', randomBytes(32).toString('base64')]) {
    assert.throws(() => new TelegramState(file, wrong), /TELEGRAM_STORAGE_KEY/);
    assert.deepEqual(readFileSync(file), original);
  }
  const corrupted = Buffer.from(original);
  corrupted[corrupted.length - 1] ^= 1;
  for (const damaged of [original.subarray(0, 0), original.subarray(0, 20), corrupted]) {
    writeFileSync(file, damaged);
    assert.throws(() => open(), /Cannot open Telegram state/);
    assert.deepEqual(readFileSync(file), damaged);
  }
});
