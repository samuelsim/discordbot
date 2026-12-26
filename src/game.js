'use strict';

const { randomInt } = require('node:crypto');

const DURATION = 10 * 60_000;
const NO_ROUND = 'No number game is running here. Say “start a number game” to play, nya~';

function playerName(username) {
  return String(username ?? '').normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}-]+/gu, ' ')
    .trim().slice(0, 32).toWellFormed() || 'Player';
}

function lead(round) {
  // Keep the first guess on a tie. Never reveal the distance until play ends.
  const best = round.guesses.reduce((a, b) => !a || b.distance < a.distance ? b : a, null);
  return best ? ' Closest guess so far was ' + best.number + ' by ' + best.name + '.' : '';
}

function status(round, now) {
  const minutes = Math.ceil((round.expires - now) / 60_000);
  return round.left + (round.left === 1 ? ' guess' : ' guesses') + ' left · ' +
    minutes + ' min remaining.' + lead(round);
}

function createGame({ now = Date.now, pick = () => randomInt(1, 101) } = {}) {
  const rooms = new Map();
  let stopped = false;

  function end(room) {
    clearTimeout(rooms.get(room)?.timer);
    rooms.delete(room);
  }

  function revoke({ roomId, author }) {
    const round = rooms.get(roomId);
    if (!round) return;
    if (round.owner === author.id) end(roomId);
    else round.guesses = round.guesses.filter(g => g.user !== author.id);
  }

  function request(msg) {
    const { roomId, author } = msg;
    if (stopped || !roomId || !author?.id || (msg.authorized && !msg.authorized())) return null;
    const text = msg.content.trim().toLowerCase().replace(/[!.]+$/, '');
    const guess = text.match(/^guess ([+-]?\d+(?:\.\d+)?)$/);
    if (!guess && !['start a number game', 'number game status', 'leave the number game',
      'stop the number game'].includes(text)) return null;
    const time = now();
    if (rooms.get(roomId)?.expires <= time) end(roomId);
    const round = rooms.get(roomId);
    if (round && text === 'leave the number game') {
      revoke(msg);
      return { text: round.owner === author.id ? 'You ended your number game.' : 'I’ve removed your guesses.' };
    }
    if (msg.canRead && !msg.canRead()) return { text: 'You need permission to read this chat’s history to play.' };
    if (text === 'start a number game') {
      if (round) return { text: 'A game is already running here. ' + status(round, time) };
      const timer = setTimeout(() => end(roomId), DURATION);
      timer.unref();
      rooms.set(roomId, { owner: author.id, secret: pick(), guesses: [], left: 10, expires: time + DURATION, timer });
      return { text: 'I picked a whole number from 1 to 100, nya~ Your group has 10 guesses and 10 minutes. ' +
        'Say “guess 42” to join. I’ll tell you if you’re warmer or colder than the previous guess.' };
    }
    if (!round) return { text: NO_ROUND };
    if (text === 'stop the number game') {
      if (author.id !== round.owner) return { text: 'Only the person who started this game can stop it.' };
      end(roomId);
      return { text: 'You ended your number game.' };
    }
    if (!guess) return { text: status(round, time) };

    const number = Number(guess[1]);
    if (!Number.isInteger(number) || number < 1 || number > 100) {
      return { text: 'Guess a whole number from 1 to 100.' };
    }
    if (round.guesses.some(g => g.number === number)) {
      return { text: 'That number was already tried. ' + status(round, time) };
    }
    const name = playerName(author.username);
    const distance = Math.abs(number - round.secret);
    const previous = round.guesses.at(-1);
    round.left--;
    if (!distance) {
      end(roomId);
      return { text: name + ' got it! My number was ' + number + ', nya~' };
    }
    round.guesses.push({ user: author.id, name, number, distance });
    if (!round.left) {
      end(roomId);
      return { text: 'Out of guesses! My number was ' + round.secret + '.' + lead(round) };
    }
    const hint = number < round.secret ? 'Try higher!' : 'Try lower!';
    const heat = !previous ? '' : distance === previous.distance ? ' Just as close!' :
      distance < previous.distance ? ' Warmer!' : ' Colder!';
    return { text: hint + heat + ' ' + status(round, time) };
  }

  function stop() {
    stopped = true;
    for (const room of rooms.keys()) end(room);
  }

  return { request, revoke, stop };
}

module.exports = { createGame };
