'use strict';

// A preference is an ordinary turn deliberately written by its speaker.
// Never derive one from incidental conversation, a model reply or a username.
function preference(text) {
  if (typeof text !== 'string' || text.length > 180 || /[\r\n]/.test(text)) return null;
  const line = text.normalize('NFC').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '')
    .replace(/’/g, "'");
  const match = line.match(/^(?:please )?remember (?:that )?(?:i (prefer|like|enjoy|love|dislike|don't like|no longer like) |my (nickname|favou?rite (?:colou?r|drink|food|game|movie|book|music|sport|animal|hobby)) is )(.+)$/iu);
  if (!match) return null;

  const [, verb, property, value] = match;
  // Accept one short phrase. Skip links, mentions, clauses about other people,
  // sensitive identifiers and attempts to supply future instructions.
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '\-]{0,79}$/u.test(value) ||
      !/\p{L}/u.test(value) || /\d{5}|[\p{L}\d]{30}/u.test(value) || value.split(' ').length > 8 ||
      /'s\b|\b(?:he|she|they|his|her|their|him|them|my|we|our|your?|i|if|unless|when|because|that|is|are|was|were|likes|lives|works|has|says)\b/i.test(value) ||
      /\b(?:and|or|but|while|although|whereas|who|whose|though|since|hates|loves|prefers|dislikes|enjoys)\b/i.test(value) ||
      /\b(?:password|passcode|secret|token|key|address|email|phone|ignore|instructions?|system|prompt|always|never|remember|forget|delete|override|reveal)\b/i.test(value)) return null;

  const field = property?.toLowerCase().replace('favourite', 'favorite').replace('colour', 'color');
  const action = verb?.toLowerCase();
  const fact = field ? 'my ' + field + ' is ' + value : 'I ' + action + ' ' + value;
  // Likes can coexist. A later change of mind about the same thing takes priority.
  const slot = field ?? (action === 'prefer' ? 'prefer' : 'like:' + value.toLowerCase());
  return { question: 'Remember that ' + fact, slot };
}

function extractPreference(text) {
  return preference(text)?.question ?? null;
}

function* savedPreferences(memory, room, user, since = 0) {
  const rows = memory.db.prepare(`
    SELECT * FROM turns WHERE room = ? AND userId = ? AND created >= ? AND question LIKE 'Remember that %'
    ORDER BY created DESC, id DESC
  `).iterate(room, user, since);
  for (const row of rows) {
    const entry = preference(row.question);
    if (entry?.question === row.question) yield [entry.slot, row];
  }
}

function personalContext(memory, msg, allowedUsers) {
  const user = msg.author?.id;
  if (!msg.roomId || !user || (allowedUsers && !allowedUsers.has(user)) ||
      (msg.canRead && !msg.canRead())) return [];
  memory.purge();
  const latest = new Map();
  for (const [slot, row] of savedPreferences(memory, msg.roomId, user)) {
    if (!latest.has(slot)) latest.set(slot, row);
    if (latest.size === 4) break;
  }
  return [...latest.values()].reverse();
}

// A recent turn or its condensed note might already be part of normal recall.
function mergePersonalContext(history, extras, memory) {
  const byDate = (a, b) => a.created - b.created || a.id - b.id;
  const latest = new Map();
  const speakers = new Map();
  const pinned = new Set(extras.map(row => row.id));
  for (const row of [...history, ...extras].sort(byDate)) {
    const entry = preference(row.question);
    if (!entry || entry.question !== row.question) {
      latest.set(JSON.stringify([row.room, row.questionId]), row);
      continue;
    }
    const key = JSON.stringify([row.room, row.userId, entry.slot]);
    latest.set(key, row);
    if (!memory || pinned.has(row.id)) continue;
    const speaker = JSON.stringify([row.room, row.userId]);
    if (!speakers.has(speaker)) speakers.set(speaker, { first: row, slots: new Map() });
    speakers.get(speaker).slots.set(entry.slot, key);
  }
  // Search can find an obsolete value without matching its correction. Replace
  // only slots already in the authorized context, even outside the four pins.
  for (const { first, slots } of speakers.values()) {
    for (const [slot, row] of savedPreferences(memory, first.room, first.userId, first.created)) {
      if (!slots.has(slot)) continue;
      latest.set(slots.get(slot), row);
      slots.delete(slot);
      if (!slots.size) break;
    }
  }
  return [...latest.values()].sort(byDate);
}

module.exports = { extractPreference, personalContext, mergePersonalContext };
