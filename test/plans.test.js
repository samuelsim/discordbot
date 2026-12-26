'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { GroupPlans } = require('../src/plans');

const yes = () => true;

function fixture(t) {
  let now = 1_800_000_000_000;
  let seq = 0;
  const plans = new GroupPlans(':memory:', () => now);
  t.after(() => plans.close());
  function msg(who = 'Kim', roomId = 'chat', extra = {}) {
    return { roomId, id: 'm' + ++seq, author: { id: who, username: who }, createdTimestamp: now, ...extra };
  }
  function ask(text, who, roomId) { return plans.request(msg(who, roomId), text, yes); }
  return { plans, msg, ask, advance: duration => { now += duration; } };
}

test('one organizer per room, self-only RSVP updates and a stable board reference', t => {
  const { plans, ask, msg } = fixture(t);
  const start = ask('Start a plan: dinner Friday 7pm');
  assert.match(start.text, /Going \(1\) · Kim/);
  start.sent('board');
  assert.match(ask('Start a plan: movie', 'Jo').text, /already/);
  const second = ask('I’m in!', 'Jo');
  assert.equal(second.boardId, 'board');
  assert.match(ask('Count me in', 'Jo').text, /Going \(2\) · Kim, Jo/);
  assert.match(ask('I might join', 'Jo').text, /Going \(1\) · Kim\nMaybe \(1\) · Jo/);
  assert.doesNotMatch(ask('Count me out', 'Jo').text, /Jo/);
  const namesake = msg('Jo');
  namesake.author.username = 'Kim';
  assert.match(plans.request(namesake, 'edit the plan: tomorrow', yes).text, /Only the organizer/);
  assert.match(ask('close the plan', 'Jo').text, /Only the organizer/);
  assert.match(ask('edit the plan: Saturday 8pm').text, /Saturday/);
  assert.doesNotMatch(ask('show the plan', 'Jo', 'other').text, /Saturday|Kim/);
  assert.doesNotMatch(plans.request(msg(), 'show the plan', () => false).text, /Saturday|Kim/);
  assert.equal(ask('close the plan').boardId, 'board');
  assert.match(ask('show the plan').text, /no active plan/);
});

test('ordinary speech, third-party requests and memory confirmations do not alter the plan', t => {
  const { ask } = fixture(t);
  ask('start a plan for hike');
  for (const text of ['yes', 'no', 'maybe', 'count Sam in', 'I’m in?', 'please do not close the plan',
    'what if I might join?', '“close the plan”', 'write a plan for a garden', 'yes, forget it']) {
    assert.equal(ask(text, 'Jo'), null);
  }
  assert.match(ask('plan status').text, /Going \(1\) · Kim/);
});

test('model suggestions never authorize writes or confirm other proposals', t => {
  const { plans, msg, ask, advance } = fixture(t);
  const propose = () => plans.request(msg(), 'Let’s eat', yes, { action: 'start', details: 'dinner' });
  const first = propose();
  assert.match(first.text, /confirm plan/);
  assert.match(ask('confirm plan').text, /no matching/);
  first.sent('late');
  assert.match(ask('confirm plan').text, /no matching/);
  propose().sent('question');
  assert.match(ask('confirm plan', 'Jo').text, /no matching/);
  assert.match(ask('confirm plan', 'Kim', 'elsewhere').text, /no matching/);
  advance(120_000);
  assert.match(ask('confirm plan').text, /no matching/);
  propose().sent('question');
  assert.match(plans.request(msg(), 'confirm plan', yes, { action: 'confirm' }).text, /Please tell me/);
  assert.match(ask('plan status').text, /no active plan/);
  propose().sent('question');
  assert.match(ask('cancel plan').text, /cancelled/);
  assert.match(ask('confirm plan').text, /no matching/);
  propose().sent('question');
  assert.match(plans.request(msg('Kim', 'chat', { reference: { messageId: 'question' } }),
    'confirm plan', yes).text, /dinner/);
  assert.match(ask('confirm plan').text, /no matching/);
  const close = plans.request(msg(), 'Finish', yes, { action: 'close' });
  close.sent('question');
  ask('I’m in', 'Jo');
  assert.match(ask('confirm plan').text, /no matching/);
  assert.match(ask('plan status').text, /Jo/);
});

test('a deleted prompt, changed permissions or unrelated reply invalidates confirmation', t => {
  const { plans, msg, ask } = fixture(t);
  ask('start a plan for coffee');
  const propose = () => plans.request(msg('Alex'), 'Sounds fun', yes, { action: 'join' }).sent('question');
  propose();
  plans.remove({ roomId: 'chat', id: 'question' });
  assert.match(ask('confirm plan', 'Alex').text, /no matching/);
  propose();
  plans.request(msg('Alex'), 'confirm plan', () => false);
  propose();
  const wrong = msg('Alex', 'chat', { reference: { messageId: 'other' } });
  assert.match(plans.request(wrong, 'confirm plan', yes).text, /no matching/);
  assert.doesNotMatch(ask('plan status').text, /Alex/);
});

test('deletion and consent withdrawal erase only current records in the relevant room', t => {
  const { plans, msg, ask } = fixture(t);
  ask('start a plan for coffee').sent('board');
  ask('start a plan for tea', 'Kim', 'other');
  const old = msg('Jo');
  const latest = msg('Jo');
  plans.request(old, 'count me in', yes);
  plans.request(latest, 'mark me as maybe', yes);
  assert.equal(plans.remove(old), null);
  assert.match(ask('show the plan').text, /Jo/);
  assert.doesNotMatch(plans.remove(latest).text, /Jo/);
  ask('count me in', 'Jo');
  assert.doesNotMatch(plans.revoke(msg('Jo')).text, /Jo/);
  assert.equal(plans.revoke(msg()).boardId, 'board');
  assert.match(ask('show the plan').text, /no active plan/);
  assert.match(ask('show the plan', 'Kim', 'other').text, /tea/);
  ask('start a plan for coffee').sent('new-board');
  plans.remove({ roomId: 'chat', id: 'new-board' });
  assert.match(ask('show the plan').text, /no active plan/);
});

test('shared SQLite state survives restarts and expires 30 days from creation even after edits', t => {
  let now = 1_800_000_000_000;
  const db = new DatabaseSync(':memory:');
  const first = new GroupPlans(db, () => now);
  const msg = { roomId: 'test', id: '1', author: { id: '1', username: 'Jo' } };
  first.request(msg, 'start a plan for coffee', yes).sent('board');
  first.close();
  const second = new GroupPlans(db, () => now);
  t.after(() => { second.close(); db.close(); });
  now += 30 * 86_400_000 - 1;
  assert.equal(second.request({ ...msg, id: '2' }, 'edit the plan: tea', yes).boardId, 'board');
  now++;
  assert.match(second.request(msg, 'show the plan', yes).text, /no active plan/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM plans_rooms').get().n, 0);
});

test('large rosters stay readable and displayed details cannot trigger mentions', t => {
  const { ask } = fixture(t);
  ask('start a plan: @everyone <@123> ' + 'x'.repeat(420));
  for (let i = 0; i < 100; i++) ask(i % 2 ? 'count me in' : 'mark me as maybe', i + '@' + '🐱'.repeat(30));
  const { text } = ask('show the plan');
  assert.match(text, /Going \(51\)/);
  assert.match(text, /Maybe \(50\)/);
  assert.doesNotMatch(text, /@/);
  assert.ok(text.length <= 2000 && text.isWellFormed());
});
