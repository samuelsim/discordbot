'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OpenAI } = require('openai');
const { availableModels, createAssistant, ModelUnavailable } = require('../src/openai');

// Exercise the real SDK's HTTP serialization and response parsing without using credentials.
function fakeAPI(ids) {
  const posts = [];
  const client = new OpenAI({
    apiKey: 'offline',
    baseURL: 'https://offline.invalid/v1',
    maxRetries: 0,
    async fetch(url, init) {
      const path = new URL(url).pathname;
      if (path === '/v1/models') {
        return Response.json({ object: 'list', data: ids.map(id => ({ id })) });
      }
      posts.push({ path, body: JSON.parse(init.body) });
      if (path === '/v1/images/generations') {
        return Response.json({ data: [{ b64_json: Buffer.from('png').toString('base64') }] });
      }
      assert.equal(path, '/v1/responses');
      return Response.json({
        object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello!' }] }],
      });
    },
  });
  return { posts, client };
}

test('selects the newest numeric versions, skipping snapshots and specialist models', async () => {
  const { client } = fakeAPI([
    'gpt-6.10-astra', 'gpt-6.9-astra', 'gpt-6-astra', 'gpt-7-sol', 'gpt-7-astra-law',
    'gpt-7-astra-2026-12-24', 'gpt-8-astra-preview', 'gpt-image-3-sunburst',
    'gpt-image-2.6-sunburst', 'gpt-image-4-flare',
  ]);
  assert.deepEqual(await availableModels(client), { chat: 'gpt-6.10-astra', image: 'gpt-image-3-sunburst' });
});

test('uses Responses with max reasoning and discovers an upgrade without a restart', async () => {
  const ids = ['gpt-6.3-astra'];
  const { client, posts } = fakeAPI(ids);
  const generate = createAssistant(client, 'Kirara');
  const input = [{ role: 'user', content: 'Hello' }];
  assert.deepEqual(await generate({ userId: '123', input }), { text: 'Hello!' });
  const { body } = posts[0];
  assert.equal(body.model, 'gpt-6.3-astra');
  assert.deepEqual(body.reasoning, { effort: 'max' });
  assert.equal(body.instructions, 'Kirara');
  assert.deepEqual(body.input, input);
  assert.equal(body.store, false);
  assert.match(body.safety_identifier, /^[a-f0-9]{64}$/);
  assert.ok(!('top_p' in body));
  ids.push('gpt-7-astra');
  await generate({ userId: '123', input });
  assert.equal(posts[1].body.model, 'gpt-7-astra');
  assert.equal(posts[1].body.reasoning.effort, 'max');
});

test('image API uses Sunburst at max quality and decodes the returned file', async () => {
  const { client, posts } = fakeAPI(['gpt-image-2.6-sunburst']);
  const result = await createAssistant(client, '')({ userId: '123', imagePrompt: 'a cat' });
  assert.deepEqual(result.image, Buffer.from('png'));
  assert.equal(posts[0].path, '/v1/images/generations');
  const { model, prompt, quality, complexity } = posts[0].body;
  assert.deepEqual({ model, prompt, quality, complexity },
    { model: 'gpt-image-2.6-sunburst', prompt: 'a cat', quality: 'max', complexity: 'high' });
});

test('missing access never causes a silent downgrade or billable fallback', async () => {
  const { client, posts } = fakeAPI(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-image-2.5-sunburst']);
  const generate = createAssistant(client, 'Kirara');
  await assert.rejects(generate({ userId: '123', input: [] }), ModelUnavailable);
  await assert.rejects(generate({ userId: '123', imagePrompt: 'a cat' }), ModelUnavailable);
  assert.equal(posts.length, 0);
});

test('handles refusals while rejecting incomplete results', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  const response = {
    status: 'completed', output_text: '',
    output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Sorry.' }] }],
  };
  client.responses.create = async () => response;
  const generate = createAssistant(client, 'Kirara');
  assert.deepEqual(await generate({ userId: '123', input: [] }), { text: 'Sorry.' });
  response.status = 'incomplete';
  await assert.rejects(generate({ userId: '123', input: [] }), /Incomplete/);
});

test('concurrent model discovery shares one lookup and recovers immediately after rejection', async () => {
  const client = { models: { list: test.mock.fn(async () => { throw new Error('offline'); }) } };
  const first = availableModels(client);
  assert.equal(first, availableModels(client));
  await assert.rejects(first, /offline/);
  assert.equal(client.models.list.mock.callCount(), 1);
  client.models.list = async () => ({ data: [{ id: 'gpt-7-astra' }] });
  assert.equal((await availableModels(client)).chat, 'gpt-7-astra');
});
