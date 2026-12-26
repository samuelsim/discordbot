'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGame } = require('../src/game');

function fixture(t, answer = 61) {
  let now = Date.UTC(2026, 0, 1);
  const game = createGame({ now: () => now, pick: () => answer });
  t.after(game.stop);
  const msg = (content, id = 'Kim', roomId = 'discord/channel') =>
    ({ content, roomId, author: { id, username: id }, canRead: () => true });
  const send = (...args) => game.request(msg(...args))?.text;
  return { game, msg, send, advance: n => { now += n; } };
}

test('the group shares hints, the first closest guess leads on ties and a win ends play', t => {
  const { send } = fixture(t);
  assert.match(send('Start a number game!'), /10 guesses and 10 minutes/);
  assert.match(send('guess 30'), /higher! 9 guesses left.*30 by Kim/);
  assert.match(send('guess 63', 'Jo'), /lower! Warmer! 8 guesses left.*63 by Jo/);
  assert.match(send('guess 59'), /higher! Just as close!.*63 by Jo/);
  assert.match(send('guess 80', 'Sam'), /lower! Colder!.*63 by Jo/);
  assert.match(send('guess 61', 'Kim'), /Kim got it! My number was 61/);
  assert.match(send('number game status'), /No number game/);
});

test('invalid and duplicate guesses do not spend attempts, and a loss reveals the number', t => {
  const { send } = fixture(t, 100);
  send('start a number game');
  for (const value of ['0', '101', '1.2', '-9']) assert.match(send('guess ' + value), /whole number/);
  send('guess 1');
  assert.match(send('guess 1', 'Lee'), /already tried.*9 guesses/);
  for (let i = 2; i <= 9; i++) send('guess ' + i);
  assert.match(send('number game status'), /1 guess left/);
  assert.match(send('guess 10', 'Sky'), /Out of guesses! My number was 100.*10 by Sky/);
  assert.match(send('guess 100'), /No number game/);
});

test('chat, memory, plan and cancellation requests do not activate play', t => {
  const { msg, game, send } = fixture(t);
  for (const text of ['guess who', '42', 'What if I guess 42?', 'guess 42 for Sam', '“guess 42”',
    'start a plan for Friday', 'stop generating', 'cancel my request', 'forget my last message']) {
    assert.equal(game.request(msg(text)), null);
  }
  assert.equal(game.request({ ...msg('start a number game'), authorized: () => false }), null);
  assert.match(send('number game status'), /No number game/);
  send('start a number game');
  assert.match(game.request({ ...msg('guess 61'), canRead: () => false }).text, /permission/);
  assert.match(send('number game status'), /10 guesses left/);
});

test('rooms and accounts remain separate, even with duplicate names', t => {
  const { msg, game, send } = fixture(t);
  send('start a number game');
  send('guess 22');
  assert.match(send('start a number game', 'Jo'), /already running.*9 guesses/);
  const impostor = msg('stop the number game', 'another-account');
  impostor.author.username = 'Kim';
  assert.match(game.request(impostor).text, /Only the person/);
  assert.match(send('guess 61', 'Kim', 'telegram/topic'), /No number game/);
  send('start a number game', 'Kim', 'telegram/topic');
  assert.match(send('stop the number game'), /ended/);
  assert.match(send('number game status', 'Jo', 'telegram/topic'), /10 guesses left/);
});

test('revocation and voluntary exit remove player information or end the starter’s game', t => {
  const { msg, game, send } = fixture(t);
  send('start a number game');
  const guess = msg('guess 55', 'account');
  guess.author.username = '@everyone\n<@123> *Sam*';
  const first = game.request(guess).text;
  assert.match(first, /Sam/);
  assert.doesNotMatch(first, /[@<>\r\n*]/);
  send('guess 22', 'Jo');
  game.revoke(guess);
  assert.match(send('number game status'), /8 guesses left.*22 by Jo/);
  assert.doesNotMatch(send('number game status'), /Sam/);
  send('leave the number game', 'Jo');
  assert.doesNotMatch(send('number game status'), /Jo/);
  game.revoke(msg(''));
  assert.match(send('number game status'), /No number game/);
});

test('rounds expire exactly ten minutes after start and stop permanently clears the handler', t => {
  const { advance, game, send } = fixture(t, 1);
  send('start a number game');
  advance(600_000 - 1);
  assert.match(send('guess 100'), /lower/);
  advance(1);
  assert.match(send('guess 1'), /No number game/);
  send('start a number game');
  assert.match(send('guess 1'), /got it/);
  send('start a number game');
  game.stop();
  assert.equal(send('start a number game'), undefined);
});
