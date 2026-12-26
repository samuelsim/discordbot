'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OpenAI } = require('openai');
const { availableModels, createAssistant, summarize, ModelUnavailable } = require('../src/openai');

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
  assert.match(body.instructions, /^Kirara/);
  assert.match(body.instructions, /30 days/);
  assert.equal(body.tools[0].type, 'web_search');
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.max_tool_calls, undefined);
  assert.deepEqual(body.input, input);
  assert.equal(body.store, false);
  assert.match(body.safety_identifier, /^[a-f0-9]{64}$/);
  assert.ok(!('top_p' in body));
  ids.push('gpt-7-astra');
  await generate({ userId: '123', input });
  assert.equal(posts[1].body.model, 'gpt-7-astra');
  assert.equal(posts[1].body.reasoning.effort, 'max');
});

test('offers native image generation at maximum quality and lets Astra route plain text', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra', 'gpt-image-2.6-sunburst']);
  const input = [{ role: 'user', content: 'Please paint a cat' }];
  client.responses.create = async options => {
    assert.deepEqual(options.input, input);
    assert.equal(options.tool_choice, 'auto');
    assert.deepEqual(options.tools.find(t => t.type === 'image_generation'), {
      type: 'image_generation', model: 'gpt-image-2.6-sunburst', quality: 'max',
      complexity: 'high', size: 'auto', output_format: 'png',
    });
    return { status: 'completed', output: [
      { type: 'image_generation_call', result: Buffer.from('png').toString('base64'), status: 'completed' },
    ] };
  };
  const result = await createAssistant(client, '')({ userId: '123', input });
  assert.deepEqual(result.images, [Buffer.from('png')]);
});

test('missing access never causes a silent downgrade or billable fallback', async () => {
  const { client, posts } = fakeAPI(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-image-2.5-sunburst']);
  const generate = createAssistant(client, 'Kirara');
  await assert.rejects(generate({ userId: '123', input: [] }), ModelUnavailable);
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


test('renders clickable sources from each output part, preserving emoji, claims and punctuation', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  const url = 'https://www.example.org/a(b)';
  const marker = '([example.org](' + url + '))';
  const citation = { type: 'url_citation', start_index: 3, end_index: marker.length + 3, url };
  client.responses.create = async () => ({
    status: 'completed', output: [
      { type: 'web_search_call', status: 'completed' },
      { type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'intermediate' }] },
      { type: 'message', content: [
        { type: 'output_text', text: '😺猫 ' + marker + '.', annotations: [citation] },
        { type: 'output_text', text: 'XYZ', annotations: [{ ...citation, start_index: 0, end_index: 3 }] },
        { type: 'output_text', text: 'More [1]', annotations: [{ ...citation, url: 'javascript:unsafe', start_index: 5, end_index: 8 }] },
      ] },
    ],
  });
  const result = await createAssistant(client, 'Kirara')({ userId: '1', input: [] });
  const link = '[example.org](<https://www.example.org/a%28b%29>)';
  assert.equal(result.text, '😺猫 ' + link + '.\nXYZ ' + link + '\nMore');
});

test('preserves punctuation after a UTF-16 citation following an emoji', () => {
  const { responseText } = require('../src/citations');
  const url = 'https://example.org/abc';
  const text = '😺 Result ([A](' + url + ')).';
  const annotations = [{ type: 'url_citation', start_index: text.indexOf('('), end_index: text.length - 1, url }];
  const output = [{ type: 'message', content: [{ type: 'output_text', text, annotations }] }];
  assert.equal(responseText({ output }), '😺 Result [example.org](<https://example.org/abc>).');
});

test('only reads channel context on demand, replays reasoning, and keeps web tools out of the follow-up', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  const readChannel = test.mock.fn(async () => [{ author: 'Kim', text: 'coffee' }]);
  const generate = createAssistant(client, 'Kirara');
  const input = [{ role: 'user', content: 'What happened?' }];
  await generate({ userId: '1', input, readChannel });
  assert.equal(readChannel.mock.callCount(), 0);
  const output = [
    { type: 'reasoning', encrypted_content: 'temporary' },
    { type: 'function_call', name: 'read_channel_context', call_id: 'c1', arguments: '{}' },
  ];
  const calls = [];
  client.responses.create = async options => {
    calls.push(options);
    if (calls.length === 1) return { status: 'completed', output };
    return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Coffee.' }] }] };
  };
  const result = await generate({ userId: '1', input, readChannel });
  assert.deepEqual(result, { text: 'Coffee.', usedChannel: true });
  assert.equal(readChannel.mock.callCount(), 1);
  assert.equal(calls[0].tools[1].name, 'read_channel_context');
  assert.deepEqual(calls[1].input.slice(0, -1), [...input, ...output]);
  assert.equal(calls[1].input.at(-1).call_id, 'c1');
  assert.deepEqual(calls[1].tools, []);
  assert.equal(calls[1].store, false);
});

test('review_memory has a strict schema and routes a topic to local review', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  client.responses.create = async ({ tools }) => {
    const tool = tools.find(item => item.name === 'review_memory');
    assert.equal(tool.strict, true);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.parameters.required, ['action', 'topic']);
    assert.ok(!tool.parameters.properties.action.enum.includes('confirm'));
    return { status: 'completed', output: [
      { type: 'function_call', name: tool.name, arguments: '{"action":"topic","topic":" 京都 "}' },
    ] };
  };
  const result = await createAssistant(client, '')({ userId: '1', input: '京都の話を忘れて' });
  assert.deepEqual(result, { memoryRequest: { action: 'topic', topic: '京都' } });
});

test('malformed memory calls and model-generated confirmations only ask for clarification', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  const generate = createAssistant(client, '');
  for (const args of ['{', '{"action":"all"}', '{"action":"topic","topic":1}', '{"action":"confirm","topic":""}']) {
    client.responses.create = async () => ({ status: 'completed', output: [
      { type: 'function_call', name: 'review_memory', arguments: args },
    ] });
    assert.deepEqual(await generate({ userId: '1', input: [] }), { memoryRequest: { action: 'clarify' } });
  }
});

test('mixed memory and channel calls never fetch channel chat or send a follow-up', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  const readChannel = test.mock.fn();
  client.responses.create = test.mock.fn(async () => ({ status: 'completed', output: [
    { type: 'function_call', name: 'read_channel_context', arguments: '{}' },
    { type: 'function_call', name: 'review_memory', arguments: '{"action":"all","topic":""}' },
  ] }));
  const result = await createAssistant(client, '')({ userId: '1', input: [], readChannel });
  assert.deepEqual(result, { memoryRequest: { action: 'clarify' } });
  assert.equal(readChannel.mock.callCount(), 0);
  assert.equal(client.responses.create.mock.callCount(), 1);
});

test('summaries request structured output at maximum effort without any tools', async () => {
  const { client } = fakeAPI(['gpt-6.3-astra']);
  client.responses.create = async opts => {
    assert.equal(opts.store, false);
    assert.equal(opts.reasoning.effort, 'max');
    assert.equal(opts.text.format.type, 'json_schema');
    assert.equal(opts.tools, undefined);
    return { status: 'completed', output_text: '{"notes":["likes tea"]}' };
  };
  assert.deepEqual(await summarize(client, [{ question: 'I like tea', answer: 'ok' }]), ['likes tea']);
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
