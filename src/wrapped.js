'use strict';

const { RETENTION } = require('./memory');

function count(n, singular, plural = singular + 's') {
  return n.toLocaleString('en-US') + ' ' + (n === 1 ? singular : plural);
}

// The adapter verifies permission and explicit intent. No message content,
// account IDs or per-person statistics leave this aggregate query.
function wrapped(memory, msg, allowedUsers) {
  const now = memory.now();
  const allowed = allowedUsers == null ? null : JSON.stringify([...allowedUsers]);
  const stats = memory.db.prepare(`
    WITH retained AS (
      SELECT userId, CAST(created / 86400000 AS INTEGER) AS day,
             answer IS NULL AS note, parentId IS NOT NULL AS reply
      FROM turns
      WHERE room = ? AND created > ? AND created <= ?
        AND (? IS NULL OR userId IN (SELECT value FROM json_each(?)))
    ), days AS (
      SELECT day, count(DISTINCT userId) AS participants FROM retained GROUP BY day
    )
    SELECT count(*) AS exchanges, count(DISTINCT userId) AS people,
           sum(note) AS notes, sum(reply) AS replies,
           (SELECT count(*) FROM days) AS active,
           (SELECT count(*) FROM days WHERE participants >= 2) AS shared
    FROM retained
  `).get(msg.roomId, now - RETENTION, now, allowed, allowed);

  if (!stats.exchanges) return 'I have no saved exchanges here from the past 30 days to recap, nya~';
  return [
    '🐾 Kirara’s Group Wrapped · past 30 days',
    count(stats.exchanges, 'saved exchange') + ' with ' + count(stats.people, 'person', 'people'),
    count(stats.active, 'active day') + ' (UTC) · ' + count(stats.shared, 'day') + ' with multiple speakers',
    count(stats.replies, 'exchange') + ' started as a reply',
    count(stats.notes, 'exchange') + (stats.notes === 1 ? ' is' : ' are') + ' now in short notes',
    'I only counted exchanges still in my memory here, nya~',
  ].join('\n');
}

module.exports = { wrapped };
