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
