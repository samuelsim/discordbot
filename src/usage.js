'use strict';

const { DatabaseSync } = require('node:sqlite');

const KINDS = ['chat', 'context', 'summary', 'proactive'];
const DAY = 86_400_000;
const REFERENCE_USD = 200;
const day = time => new Date(time).toISOString().slice(0, 10);
const valid = n => Number.isSafeInteger(n) && n >= 0;
const count = n => valid(n) ? n : 0;
const dollars = nano => '$' + (nano / 1e9).toFixed(4);

// Standard USD per million tokens. https://developers.openai.com/api/docs/pricing
// Keep newly discovered model families unpriced until their rates are verified.
function modelName(value) {
  return typeof value === 'string' && /^gpt-(?:image-)?\d{1,3}(?:\.\d{1,3})?-(?:astra|sunburst)(?:-\d{4}-\d{2}-\d{2})?$/.test(value)
    ? value.replace(/-\d{4}-\d{2}-\d{2}$/, '') : 'unknown';
}

// Hosted tools have a separate usage breakdown. Missing cached image counts
// do not imply zero. Price only the parts with a known modality and rate.
function imageCost(usage, metrics) {
  const input = usage?.input_tokens_details;
  const output = usage?.output_tokens_details;
  const cache = usage?.cached_tokens_details;
  const imageReads = count(cache?.cached_image_tokens);
  const textReads = count(cache?.cached_text_tokens);
  metrics.toolInput = count(usage?.input_tokens);
  metrics.toolOutput = count(usage?.output_tokens);
  metrics.toolReads = count(usage?.cached_tokens ?? (imageReads + textReads));
  let cost = 0;
  if (valid(input?.image_tokens) && valid(input?.text_tokens) &&
      input.image_tokens + input.text_tokens === usage.input_tokens &&
      (cache || usage.cached_tokens === 0 || usage.input_tokens === 0) &&
      metrics.toolReads === imageReads + textReads &&
      imageReads <= input.image_tokens && textReads <= input.text_tokens) {
    cost += (input.image_tokens - imageReads) * 8 + imageReads * 2;
    cost += (input.text_tokens - textReads) * 5 + textReads * 1.25;
  } else metrics.missingImage = 1;
  if (valid(output?.image_tokens) && output.image_tokens > 0 && output.image_tokens <= metrics.toolOutput) {
    cost += output.image_tokens * 30;
    if (metrics.toolOutput !== output.image_tokens) metrics.missingImage = 1;
  } else metrics.missingImage = 1;
  return cost;
}

const FIELDS = [
  'calls', 'inputTokens', 'outputTokens', 'reasoning', 'reads', 'writes30', 'writes12',
  'searches', 'unknownSearches', 'images', 'toolInput', 'toolOutput', 'toolReads',
  'nanoUSD', 'unpriced', 'missingUsage', 'missingImage',
];

function measure(response) {
  const { usage, output = [], tool_usage: tools } = response;
  const model = modelName(response.model);
  const m = Object.fromEntries(FIELDS.map(key => [key, 0]));
  m.calls = 1;
  m.inputTokens = count(usage?.input_tokens);
  m.outputTokens = count(usage?.output_tokens);
  m.reasoning = count(usage?.output_tokens_details?.reasoning_tokens);
  const details = usage?.input_tokens_details;
  m.reads = count(details?.cached_tokens);
  const writes = count(details?.cache_write_tokens);
  const split = details?.cache_write_tokens_details;
  m.writes12 = split ? count(split.ttl_12h_tokens) : response.prompt_cache_options?.ttl === '12h' ? writes : 0;
  m.writes30 = split ? count(split.ttl_30m_tokens) : writes - m.writes12;
  const ordinary = m.inputTokens - m.reads - m.writes30 - m.writes12;
  const standard = !response.service_tier || ['auto', 'default'].includes(response.service_tier);
  let cost = 0;
  if (model !== 'gpt-6.3-astra' || !standard) m.unpriced = 1;
  else if (!valid(usage?.input_tokens) || !valid(usage?.output_tokens) || ordinary < 0 ||
      (valid(details?.cache_write_tokens) && writes !== m.writes30 + m.writes12)) m.missingUsage = 1;
  else {
    if (!valid(details?.cached_tokens) || (!split && !valid(details?.cache_write_tokens))) m.missingUsage = 1;
    const long = m.inputTokens > 272_000;
    cost += (ordinary * 8 + m.reads * 0.4 + m.writes30 * 10 + m.writes12 * 20) * (long ? 2 : 1);
    cost += m.outputTokens * (long ? 60 : 40); // Already includes reasoning.
  }

  const billed = tools?.web_search?.num_requests;
  if (valid(billed)) {
    m.searches = billed;
    cost += billed * 10_000; // $0.01 per billable search. Page opens are excluded.
  } else {
    m.unknownSearches = output.filter(item => item.type === 'web_search_call' && item.action?.type === 'search').length;
  }
  m.images = output.filter(item => item.type === 'image_generation_call' && item.status === 'completed').length;
  let imageModel = '';
  if (m.images || tools?.image_gen?.total_tokens) {
    imageModel = modelName(response.tools?.find(tool => tool.type === 'image_generation')?.model);
    const image = imageCost(tools?.image_gen, m);
    if (imageModel === 'gpt-image-2.6-sunburst' && standard) cost += image;
    else m.unpriced = 1;
  }
  m.nanoUSD = Math.round(cost * 1000);
  return { model, imageModel, m };
}

class UsageLedger {
  constructor(filename, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(filename);
    // Only validated labels and numeric totals reach SQLite. No request IDs,
    // user identifiers, per-request timestamps, prompts, outputs or URLs.
    this.db.exec(`
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT, kind TEXT, model TEXT, imageModel TEXT,
        ${FIELDS.map(k => k + ' INTEGER NOT NULL').join(', ')},
        PRIMARY KEY(day, kind, model, imageModel)
      ) WITHOUT ROWID
    `);
    this.add = this.db.prepare(`
      INSERT INTO usage_daily VALUES (?, ?, ?, ?, ${FIELDS.map(() => '?').join(', ')})
      ON CONFLICT DO UPDATE SET ${FIELDS.map(k => k + ' = ' + k + ' + excluded.' + k).join(', ')}
    `);
  }

  record(kind, response) {
    if (!KINDS.includes(kind)) throw new TypeError('Unknown API request kind');
    const { model, imageModel, m } = measure(response);
    this.add.run(day(this.now()), kind, model, imageModel, ...FIELDS.map(k => m[k]));
  }

  report() {
    const today = day(this.now());
    const month = today.slice(0, 7);
    const start = day(Date.parse(today) - 29 * DAY);
    const rows = this.db.prepare('SELECT * FROM usage_daily WHERE day BETWEEN ? AND ?')
      .all([month + '-01', start].sort()[0], today);
    const first = this.db.prepare('SELECT min(day) AS first FROM usage_daily WHERE day <= ?').get(today).first;
    const days = first ? Math.min(30, 1 + (Date.parse(today) - Date.parse(first)) / DAY) : 0;
    const recent = rows.filter(r => r.day >= start);
    const current = rows.filter(r => r.day.startsWith(month));
    const sum = (key, items = current) => items.reduce((value, row) => value + row[key], 0);
    const kinds = KINDS.map(k => k + ' ' + sum('calls', current.filter(r => r.kind === k)));
    const models = [...new Set(current.flatMap(r => [r.model, r.imageModel]).filter(Boolean))];
    const total = sum('nanoUSD');
    const chat = current.filter(r => r.kind === 'chat');
    const n = sum('calls', chat);
    const percent = (100 * total / 1e9 / REFERENCE_USD).toFixed(2);
    const lines = [
      'Kirara API usage for ' + month + ' through ' + today + ' UTC',
      'Responses  ' + sum('calls') + ' (' + kinds.join(', ') + ')',
      'Models  ' + (models.join(', ') || 'none recorded'),
      'Model tokens  ' + sum('inputTokens') + ' input, ' + sum('outputTokens') + ' output including ' + sum('reasoning') + ' reasoning',
      'Prompt cache  ' + sum('reads') + ' read, ' + sum('writes30') + ' written for 30m, ' + sum('writes12') + ' written for 12h',
      'Tools  ' + sum('searches') + ' billable searches, images generated ' + sum('images'),
      'Image tool tokens  ' + sum('toolInput') + ' input including ' + sum('toolReads') + ' cached, ' + sum('toolOutput') + ' output',
      'Estimated monthly spend so far  ' + dollars(total) + ' (' + percent + '% of an illustrative $' + REFERENCE_USD + ')',
      'Estimated average per initial chat response  ' + (n ? dollars(sum('nanoUSD', chat) / n) : 'no data yet'),
      'Estimated summary costs  ' + dollars(sum('nanoUSD', current.filter(r => r.kind === 'summary'))),
      '30-day run rate  ' + (days ? dollars(sum('nanoUSD', recent) * 30 / days) +
        ' based on ' + days + ' UTC calendar ' + (days === 1 ? 'day' : 'days') : 'no data yet'),
      'Local estimates in USD. Check OpenAI billing for actual charges, limits and credits.',
    ];
    if (sum('unpriced', rows)) lines.push('Partial estimate. Unknown model or service tier prices excluded.');
    if (sum('missingUsage', rows)) lines.push('Partial estimate. Some model usage was unavailable.');
    if (sum('missingImage', rows)) lines.push('Partial estimate. Some image token or cache details were unavailable.');
    const unknownSearches = sum('unknownSearches', rows);
    if (unknownSearches) lines.push('Partial estimate. Unconfirmed web search charges excluded (' + unknownSearches + ' actions).');
    return lines.join('\n');
  }

  close() { this.db.close(); }
}

module.exports = { UsageLedger };
