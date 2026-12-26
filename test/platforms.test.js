'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync, rmdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { parseConfig } = require('../src/config');
const { createKirara } = require('../src/core');
const { ChannelMemory } = require('../src/memory');
const { GroupPlans } = require('../src/plans');
const { TelegramState } = require('../src/telegram-state');

test('either platform or both can start, and Telegram is off until explicitly configured', () => {
  const discord = { TOKEN: 'test', CHANNEL_IDS: '123456789012345678' };
  const telegram = { OPENAI_API_KEY: 'test', TELEGRAM_BOT_TOKEN: '42:test',
    TELEGRAM_CHAT_IDS: '-25,-26', TELEGRAM_STORAGE_KEY: randomBytes(32).toString('base64') };
  assert.equal(parseConfig({ ...discord, OPENAI_API_KEY: 'test' }).telegram, undefined);
  assert.equal(parseConfig(telegram).discord, undefined);
  const settings = parseConfig({ ...telegram, ...discord, TELEGRAM_USER_IDS: '13' });
  assert.ok(settings.discord);
  assert.deepEqual([...settings.telegram.channels], ['-25', '-26']);
  assert.deepEqual([...settings.telegram.users], ['13']);
  for (const invalid of [{ TELEGRAM_CHAT_IDS: '10' }, { TELEGRAM_STORAGE_KEY: '' }, { TELEGRAM_USER_IDS: '*' }]) {
    assert.throws(() => parseConfig({ ...telegram, ...invalid }), /TELEGRAM/);
  }
});

test('consent withdrawal clears shared storage and stops another person repeating recalled content', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'kirara-telegram-core-'));
  const file = join(folder, 'private.enc');
  const secret = randomBytes(32).toString('base64');
  const state = new TelegramState(file, secret);
  const flush = () => state.flush();
  const memory = new ChannelMemory(state.db, async () => [], Date.now, flush);
  const plans = new GroupPlans(state.db, Date.now, flush);
  const edits = [];
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const handle = createKirara({ plans, memory, generate({ input }) {
    asked.resolve(input);
    return answer.promise;
  } });
  t.after(() => {
    handle.stop();
    plans.close();
    memory.close();
    state.close();
    rmSync(file);
    rmdirSync(folder);
  });
  const first = {
    platform: 'telegram', roomId: 'telegram:1:-55:0', id: 'msg-1',
    author: { id: 'sam', username: 'Sam' }, content: 'start a plan for dinner',
    canRead: () => true,
    reply: async () => ({ id: 'board', async edit(msg) { edits.push(msg.content); } }),
  };
  state.grant(first);
  await handle(first);
  await memory.save({ ...first, id: 'tea' }, 'tea-answer', 'I drink tea', 'Ok');
  assert.ok(plans.get(first.roomId));
  const second = { ...first, id: 'new', author: { id: 'kim', username: 'Kim' }, content: 'What was the drink?' };
  state.grant(second);
  const task = handle(second);
  assert.match(JSON.stringify(await asked.promise), /drink tea/);
  state.withdraw(first, () => handle.revoke(first));
  answer.resolve({ text: 'Sam likes tea' });
  await task;
  assert.deepEqual(edits, ['Request cancelled.']);
  const clone = new TelegramState(file, secret);
  try {
    assert.ok(!clone.has(first));
    assert.ok(clone.has(second));
    assert.equal(clone.db.prepare('SELECT count(*) AS n FROM turns').get().n, 0);
    assert.equal(clone.db.prepare('SELECT count(*) AS n FROM plans_rooms').get().n, 0);
  } finally { clone.close(); }
});
