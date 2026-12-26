'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, PermissionFlagsBits: P, PermissionsBitField } = require('discord.js');
const { createReminderSender } = require('../src/adapters/discord-reminders');

function fixture(thread = false) {
  const calls = [];
  const replies = [];
  const config = { channels: new Set(['30']), users: new Set(['40']) };
  const reminder = { roomId: '10/20/30', channelId: '30', userId: '40', questionId: '50', text: 'feed my cat' };
  const original = {
    id: '50', guildId: '20', channelId: '30', author: { id: '40' },
    mentions: { users: new Set(['10']) }, content: '<@!10> Please remind me in 20 minutes to feed my cat',
    reply: async payload => replies.push(payload),
  };
  const permissions = P.ViewChannel | P.ReadMessageHistory | (thread ? P.SendMessagesInThreads : P.SendMessages);
  const guild = {
    id: '20',
    roles: { fetch: async () => calls.push('roles') },
    members: { fetch: async options => {
      calls.push(['member', options]);
      return { id: options.user, guild, isCommunicationDisabled: () => false };
    } },
  };
  const channel = {
    id: '30', guild, isSendable: () => true, isThread: () => thread, parentId: '60',
    permissionsFor: () => new PermissionsBitField(permissions),
    messages: { fetch: async options => { calls.push(['message', options]); return original; } },
  };
  const bot = {
    user: { id: '10' }, isReady: () => true,
    channels: { fetch: async (id, options) => {
      calls.push(['channel', id, options]);
      return id === '60' ? { id, guild } : channel;
    } },
    rest: { get: async path => { calls.push(path); return { id: '30', user_id: '40' }; } },
  };
  return { bot, config, reminder, original, channel, calls, replies, send: createReminderSender(bot, config) };
}

test('fetches fresh access and original message, then pings only the requester on that exact reply', async () => {
  const { reminder, send, replies, calls } = fixture();
  assert.equal(await send(reminder), true);
  assert.deepEqual(calls, [
    ['channel', '30', { force: true }],
    ['member', { user: '40', force: true, cache: false }],
    ['member', { user: '10', force: true, cache: false }], 'roles',
    ['message', { message: '50', force: true, cache: false }],
  ]);
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /feed my cat/);
  assert.deepEqual(replies[0].allowedMentions, { parse: [], repliedUser: true });
  assert.equal(replies[0].flags, MessageFlags.SuppressEmbeds);
  assert.equal(replies[0].failIfNotExists, true);
});

test('rejects out-of-scope reminders before doing Discord lookups', async () => {
  const { reminder, send, calls, bot } = fixture();
  for (const changes of [{ roomId: '99/20/30' }, { channelId: '31', roomId: '10/20/31' },
    { roomId: '10/20/31' }, { roomId: '10/20/30/40' }, { userId: '41' }, { questionId: '../50' }]) {
    assert.equal(await send({ ...reminder, ...changes }), false);
  }
  bot.isReady = () => false;
  assert.equal(await send(reminder), false);
  assert.deepEqual(calls, []);
});

test('refuses changed or unavailable speakers, channels, messages, permissions and tasks', async () => {
  for (const mutate of [
    f => { f.channel.id = '31'; }, f => { f.channel.guild.id = '21'; },
    f => { f.channel.isSendable = () => false; },
    f => { f.channel.guild.members.fetch = async () => null; },
    f => { f.channel.permissionsFor = m => new PermissionsBitField(m.id === '40' ? P.ViewChannel : PermissionsBitField.All); },
    f => { f.channel.permissionsFor = m => new PermissionsBitField(m.id === '10' ? P.ViewChannel : PermissionsBitField.All); },
    f => { f.channel.messages.fetch = async () => { throw { status: 404 }; }; },
    f => { f.original.id = '51'; }, f => { f.original.channelId = '31'; }, f => { f.original.guildId = '21'; },
    f => { f.original.author.id = '41'; }, f => { f.original.author.bot = true; },
    f => { f.original.webhookId = '99'; }, f => { f.original.system = true; },
    f => { f.original.mentions.users.clear(); }, f => { f.original.editedTimestamp = 2000; },
    f => { f.original.content += ' tomorrow'; }, f => { f.reminder.text = 'different task'; },
    f => { f.original.content = 'remind me in 1m to @everyone'; f.reminder.text = '@everyone'; },
  ]) {
    const f = fixture();
    mutate(f);
    assert.equal(await f.send(f.reminder), false, String(mutate));
    assert.equal(f.replies.length, 0);
  }
});

test('a thread needs fresh parent permissions, current membership and an open conversation', async () => {
  const { send, reminder, calls, replies, channel, bot } = fixture(true);
  assert.equal(await send(reminder), true);
  assert.deepEqual(calls[1], ['channel', '60', { force: true }]);
  assert.equal(calls[2], '/channels/30/thread-members/40');
  channel.archived = true;
  assert.equal(await send(reminder), false);
  channel.archived = false;
  bot.rest.get = async () => ({ id: '30', user_id: '41' });
  assert.equal(await send(reminder), false);
  bot.rest.get = async () => { throw { status: 403 }; };
  assert.equal(await send(reminder), false);
  assert.equal(replies.length, 1);
});

test('cancellation and allowlist changes while fetching the message suppress delivery', async () => {
  for (const revoke of [true, false]) {
    const { send, reminder, channel, original, config, replies } = fixture();
    const controller = new AbortController();
    channel.messages.fetch = async () => {
      if (revoke) config.users.clear();
      else controller.abort();
      return original;
    };
    assert.equal(await send(reminder, controller.signal), false);
    assert.deepEqual(replies, []);
  }
});
