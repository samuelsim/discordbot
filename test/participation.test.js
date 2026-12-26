'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createParticipation } = require('../src/participation');

function setup(t, fn = async () => 'I like that plan!') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const decide = t.mock.fn(fn);
  const bot = createParticipation({ decide });
  t.after(() => bot.stop());
  const replies = [];
  let id = 0;
  function msg(name, content = 'Hello', extra = {}) {
    return {
      id: String(++id), roomId: 'general', author: { id: name, username: name },
      content, createdTimestamp: Date.now(), canManage: () => name === 'Mod', canRead: () => true,
      reply: async payload => replies.push(payload), ...extra,
    };
  }
  function enroll() {
    bot.request(msg('Mod', 'enable proactive replies'));
    for (const user of ['A', 'B']) bot.request(msg(user, 'opt in to proactive replies'));
  }
  async function settle() {
    t.mock.timers.tick(20_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { bot, msg, replies, enroll, decide, settle };
}

test('only exact direct moderator requests can enable or disable a room', t => {
  const { bot, msg } = setup(t);
  const ask = (...args) => bot.request(msg(...args))?.text;
  assert.match(ask('A', 'opt in to proactive replies'), /off here/);
  assert.match(ask('A', 'enable proactive replies'), /Only a channel moderator/);
  assert.equal(ask('Mod', 'Please enable proactive replies tomorrow'), undefined);
  assert.match(ask('Mod', 'proactive status'), /off here/);
  assert.match(ask('Mod', 'Enable proactive replies'), /OpenAI/);
  assert.match(ask('Mod', 'proactive status'), /opted out/);
  assert.match(ask('A', 'disable proactive replies'), /Only a channel moderator/);
  assert.match(ask('A', 'opt in to proactive replies', { canRead: () => false }), /Read Message History/);
  assert.match(ask('A', 'opt in to proactive replies'), /opted in/);
  assert.match(ask('A', 'proactive status', { roomId: 'elsewhere' }), /off here/);
  assert.match(ask('B', 'proactive status'), /opted out/);
  assert.match(ask('Mod', 'disable proactive replies'), /off here/);
  ask('Mod', 'enable proactive replies');
  assert.match(ask('A', 'proactive status'), /opted out/);
});

test('room opt-in and individual consent are required even if a message supplies its own eligibility', async t => {
  const { bot, msg, replies, enroll, decide, settle } = setup(t);
  const burst = () => { bot.observe(msg('A')); bot.observe(msg('B')); };
  burst();
  await settle();
  enroll();
  burst();
  bot.observe(msg('outsider', 'private', { eligible: () => true }));
  await settle();
  burst();
  assert.equal(bot.request(msg('A', 'Can you help?')), null);
  await settle();
  assert.equal(decide.mock.callCount(), 0);
  burst();
  await settle();
  assert.equal(decide.mock.callCount(), 1);
  assert.deepEqual(replies, [{ content: 'I like that plan!' }]);
});

test('permission loss, deleted messages and explicit clearing invalidate buffered context', async t => {
  const { bot, msg, enroll, decide, settle } = setup(t);
  enroll();
  let granted = true;
  bot.observe(msg('A', 'Hello', { canRead: () => granted }));
  bot.observe(msg('B'));
  granted = false;
  await settle();
  for (const action of ['remove', 'clear']) {
    const first = msg('A');
    bot.observe(first);
    bot.observe(msg('B'));
    if (action === 'remove') bot.remove(first);
    else bot.clear(first.roomId);
    await settle();
  }
  assert.equal(decide.mock.callCount(), 0);
});

test('revocation aborts a pending decision without requiring read access and a restart clears consent', async t => {
  const pending = Promise.withResolvers();
  const { bot, msg, enroll, decide, settle, replies } = setup(t, () => pending.promise);
  enroll();
  bot.observe(msg('A'));
  bot.observe(msg('B'));
  await settle();
  const { signal } = decide.mock.calls[0].arguments[0];
  const result = bot.request(msg('A', 'opt out of proactive replies', { canRead: () => false }));
  assert.match(result.text, /opted out/);
  assert.equal(signal.aborted, true);
  pending.resolve('Too late');
  await settle();
  assert.deepEqual(replies, []);
  bot.stop();
  const restarted = createParticipation({ decide });
  assert.match(restarted.request(msg('B', 'proactive status')).text, /off here/);
  restarted.stop();
});
