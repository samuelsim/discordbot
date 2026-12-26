'use strict';

const FAILURE = 'Sorry, I couldn’t finish that request. Please try again later, nya~';
const SPEND_LIMIT = 'I’ve reached my monthly API spending limit, nya~ I can answer again when it resets or the bot owner raises it.';
const CREDITS = 'I’m out of API credits, nya~ I can answer again when credits are available.';
const QUOTA = 'My API quota is exhausted, nya~ Please ask the bot owner to check the account.';
const RATE_LIMIT = 'I’m getting too many requests right now, nya~ Please try again in a little while.';

// The SDK uses the same HTTP 429 exception for billing and temporary throttling.
const limits = new Map([
  ['api_key_spend_limit_exceeded', SPEND_LIMIT],
  ['project_spend_limit_exceeded', SPEND_LIMIT],
  ['organization_spend_limit_exceeded', SPEND_LIMIT],
  ['billing_hard_limit_reached', SPEND_LIMIT],
  ['credit_balance_exhausted', CREDITS],
  ['organization_usage_limit_exceeded', QUOTA],
  ['insufficient_quota', QUOTA],
  ['rate_limit_exceeded', RATE_LIMIT],
  ['slow_down', RATE_LIMIT],
]);

function limitNotice(error) {
  const code = error?.code ?? error?.error?.code;
  const type = error?.type ?? error?.error?.type;
  return limits.get(code) ?? limits.get(type) ?? (error?.status === 429 ? RATE_LIMIT : undefined);
}

class ModelUnavailable extends Error {}

const safeCodes = new Set([...limits.keys(), 'TokenInvalid', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT',
  'invalid_api_key', 'model_not_found', 'invalid_image_url', 'SQLITE_BUSY', 'ERR_SQLITE_ERROR']);

function reportError(stage, error) {
  // SDK messages can contain keys, signed URLs or request bodies.
  const info = [];
  if (Number.isInteger(error?.status)) info.push('HTTP ' + error.status);
  const code = error?.code ?? error?.error?.code;
  if (safeCodes.has(code) || Number.isInteger(code)) info.push(code);
  if (error instanceof ModelUnavailable) info.push(error.message);
  console.error([new Date().toISOString(), stage, ...info].join(' '));
}

module.exports = { FAILURE, limitNotice, reportError, ModelUnavailable };
