'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { UsageLedger } = require('../src/usage');

const start = Date.UTC(2026, 0, 31, 23, 59);
const response = {
  model: 'gpt-6.3-astra',
  usage: {
    input_tokens: 12_000, output_tokens: 2_000,
    input_tokens_details: {
      cached_tokens: 4_000, cache_write_tokens: 7_000,
      cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 },
    },
    output_tokens_details: { reasoning_tokens: 500 },
  },
};

function ledger(t, now = () => start) {
  const usage = new UsageLedger(':memory:', now);
  t.after(() => usage.close());
  return usage;
}

test('attributes cache writes, reads and reasoning once, using authoritative billed search counts', t => {
  const usage = ledger(t);
  usage.record('chat', {
    ...response, tool_usage: { web_search: { num_requests: 2 } },
    output: [{ type: 'web_search_call', action: { type: 'open_page' } }],
  });
  const report = usage.report();
  assert.match(report, /12000 input, 2000 output including 500 reasoning/);
  assert.match(report, /4000 read, 3000 written for 30m, 4000 written for 12h/);
  assert.match(report, /2 billable searches/);
  assert.match(report, /\$0\.2196 .*illustrative \$200/);
  assert.doesNotMatch(report, /Partial estimate/);
});

test('counts Sunburst input and output separately from the base model, with modality-specific cached rates', t => {
  const usage = ledger(t);
  usage.record('context', {
    ...response, tools: [{ type: 'image_generation', model: 'gpt-image-2.6-sunburst' }],
    output: [{ type: 'image_generation_call', status: 'completed' }],
    tool_usage: { image_gen: {
      input_tokens: 1_500, input_tokens_details: { text_tokens: 500, image_tokens: 1_000 },
      cached_tokens: 600, cached_tokens_details: { cached_text_tokens: 100, cached_image_tokens: 500 },
      output_tokens: 2_000, output_tokens_details: { image_tokens: 2_000, text_tokens: 0 },
    } },
  });
  const report = usage.report();
  assert.match(report, /gpt-image-2.6-sunburst/);
  assert.match(report, /1500 input including 600 cached, 2000 output/);
  assert.match(report, /\$0\.2667/);
  assert.doesNotMatch(report, /Partial estimate/);
});

test('unknown prices and unreported image or web charges are visible without inventing prices', t => {
  const usage = ledger(t);
  usage.record('chat', {
    ...response, model: 'gpt-7-astra',
    output: [{ type: 'image_generation_call', status: 'completed' },
      { type: 'web_search_call', action: { type: 'search' } }],
  });
  const report = usage.report();
  assert.match(report, /Unknown model/);
  assert.match(report, /image token/);
  assert.match(report, /Unconfirmed web search/);
  assert.match(report, /\$0\.0000/);
});

test('UTC month and trailing run rate handle partial months, inactive days and empty ledgers', t => {
  let time = start;
  const usage = ledger(t, () => time);
  assert.match(usage.report(), /no data yet/);
  usage.record('summary', response);
  time += 60_000;
  usage.record('proactive', response);
  const report = usage.report();
  assert.match(report, /2026-02-01 UTC/);
  assert.match(report, /summary 0, proactive 1/);
  assert.match(report, /\$0\.1996/);
  assert.match(report, /\$5\.9880 based on 2 UTC/);
  time += 29 * 86_400_000;
  assert.match(usage.report(), /\$0\.1996 based on 30 UTC/);
});

test('persists one content-free row per daily grouping and applies long context rates above 272k', t => {
  const usage = ledger(t);
  const sample = {
    ...response, id: 'private', input: 'private', output: [{ type: 'message', content: 'private' }],
    usage: { ...response.usage, input_tokens: 273_000 },
  };
  usage.record('summary', sample);
  usage.record('summary', sample);
  const rows = usage.db.prepare('SELECT * FROM usage_daily').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calls, 2);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.match(usage.report(), /\$9\.0704/);
  assert.throws(() => usage.record('private', sample), /Unknown/);
});

test('marks missing cache details partial and keeps summary costs out of the chat average', t => {
  const usage = ledger(t);
  usage.record('chat', response);
  usage.record('summary', { ...response, usage: { input_tokens: 1000, output_tokens: 1000 } });
  const report = usage.report();
  assert.match(report, /average per initial chat response +\$0\.1996/);
  assert.match(report, /summary costs +\$0\.0480/);
  assert.match(report, /Partial estimate/);
});
