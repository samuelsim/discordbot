'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GroupPlans } = require('../src/plans');
const { createKirara } = require('../src/core');
const { ChannelMemory } = require('../src/memory');
const { discordHandler } = require('../src/adapters/discord');

function setup(t) {
  const memory = new ChannelMemory(':memory:', async () => []);
  const plans = new GroupPlans(memory.db);
  t.after(() => { plans.close(); memory.close(); });
  const generate = t.mock.fn(async () => ({ planRequest: { action: 'start', details: 'Pizza Friday' } }));
  const core = createKirara({ memory, plans, generate });
  const handle = discordHandler({ channels: new Set(['room']) }, core);
  const edit = t.mock.fn(async () => {});
  const reply = t.mock.fn(async () => ({ id: 'post', edit }));
  const msg = {
    id: 'first', guildId: 'server', channelId: 'room', client: { user: { id: '1' } },
    channel: { messages: { edit } }, author: { id: '2', username: 'Jo' },
    mentions: { users: new Set(['1']) }, attachments: { find() {} },
    member: { permissionsIn: () => ({ has: () => true }) }, reply, content: '<@1> start a plan for dinner',
  };
  return { handle, generate, plans, memory, msg, edit, reply };
}

test('Discord RSVP buttons use the live board and requester permissions without a model call', async t => {
  const { handle, generate, msg, edit, reply } = setup(t);
  await handle(msg);
  const buttons = reply.mock.calls[0].arguments[0].components[0].components;
  const button = {
    ...msg, id: 'button', isButton: () => true, inGuild: () => true,
    message: { author: msg.client.user, id: 'post' }, user: { id: 'friend', username: 'Sam' },
    memberPermissions: { has: () => true }, customId: buttons[0].custom_id,
    deferReply: t.mock.fn(), editReply: t.mock.fn(),
  };
  await handle.button(button);
  assert.equal(edit.mock.calls[0].arguments[0], 'post');
  assert.match(edit.mock.calls[0].arguments[1].content, /Going \(2\).*Sam/);
  await handle.button({ ...button, memberPermissions: { has: () => false } });
  await handle.button({ ...button, message: { ...button.message, id: 'stale' } });
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(generate.mock.callCount(), 0);
});

test('model proposals require a separate human confirmation and never enter conversational memory', async t => {
  const { handle, generate, plans, memory, msg, edit } = setup(t);
  await handle({ ...msg, content: '<@1> organise a pizza evening for us' });
  assert.ok(generate.mock.calls[0].arguments[0].allowPlans);
  assert.match(edit.mock.calls[0].arguments[0].content, /confirm plan/);
  const roomId = '1/server/room';
  assert.equal(plans.get(roomId), null);
  await handle({ ...msg, id: 'confirm', content: '<@1> confirm plan' });
  assert.equal(plans.get(roomId).details, 'Pizza Friday');
  assert.deepEqual(memory.recall({ roomId, author: msg.author }, ''), []);
});

test('concurrent RSVPs serialize edits to keep the latest roster visible', async t => {
  const { handle, msg, edit } = setup(t);
  await handle(msg);
  let finish;
  edit.mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const rsvp = id => handle({ ...msg, id, author: { id, username: id }, content: '<@1> count me in' });
  const pending = Promise.all([rsvp('a'), rsvp('b')]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(edit.mock.callCount(), 1);
  finish();
  await pending;
  assert.match(edit.mock.calls[1].arguments[1].content, /Going \(3\)/);
});
