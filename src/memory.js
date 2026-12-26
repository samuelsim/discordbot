'use strict';

const { DatabaseSync } = require('node:sqlite');
const { extractPreference } = require('./social');
const { reportError } = require('./errors');

const RETENTION = 30 * 24 * 60 * 60 * 1000;
const RECENT = 24;
const BATCH = 8;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function words(text) {
  return [...segmenter.segment(text.toLowerCase())].filter(word => word.isWordLike)
    .map(word => word.segment);
}

function searchQuery(text) {
  return [...new Set(words(text).filter(word => word.length > 1))]
    .slice(0, 16).map(word => '"' + word.replaceAll('"', '""') + '"').join(' OR ');
}

// Topic selection can lead to deletion. Require whole subject words, rather
// than matching every exchange containing a word like "my" or "about".
const filler = new Set(('a an the my me i you your our we us all any about on of in for to and ' +
  'is was are were what that this did do have had has said say told tell remember forget please ' +
  'memory memories messages conversations exchanges discussion talked').split(' '));

function topicWords(text) {
  return words(text.normalize('NFKC').replace(/['’]s\b/giu, '').replace(/\p{P}+/gu, ' '));
}

function clip(text, length) {
  return text.length <= length ? text : text.slice(0, length - 1).toWellFormed() + '…';
}

class ChannelMemory {
  constructor(path, summarize, now = Date.now, flush = () => {}) {
    this.now = now;
    this.summarize = summarize;
    this.recent = new Map();
    this.summarizing = new Set();
    this.ownsDb = !(path instanceof DatabaseSync);
    this.db = this.ownsDb ? new DatabaseSync(path) : path;
    this.flush = flush;
    this.db.exec(`
      PRAGMA auto_vacuum = FULL;
      PRAGMA secure_delete = ON;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY, room TEXT NOT NULL, created INTEGER NOT NULL,
        userId TEXT NOT NULL, username TEXT NOT NULL,
        questionId TEXT UNIQUE NOT NULL, answerId TEXT, parentId TEXT,
        question TEXT NOT NULL, answer TEXT
      );
      CREATE INDEX IF NOT EXISTS expiry ON turns(created);
      CREATE INDEX IF NOT EXISTS recent ON turns(room, created DESC, id DESC) WHERE answer IS NOT NULL;
      CREATE INDEX IF NOT EXISTS speaker ON turns(room, userId, created DESC);
      CREATE INDEX IF NOT EXISTS replies ON turns(answerId);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(terms);
      INSERT INTO search(search, rank) VALUES('secure-delete', 1);
      CREATE TRIGGER IF NOT EXISTS forget_note AFTER DELETE ON turns WHEN old.answer IS NULL BEGIN
        DELETE FROM search WHERE rowid = old.id;
      END;
    `);
    this.purge();
    this.timer = setInterval(() => {
      try { this.purge(); } catch (error) { reportError('Memory cleanup failed', error); }
    }, 60_000);
    this.timer.unref();
  }

  purge() {
    const expired = this.db.prepare('DELETE FROM turns WHERE created <= ?').run(this.now() - RETENTION);
    if (expired.changes) { this.recent.clear(); this.flush(); }
  }

  history(room) {
    if (!this.recent.has(room)) {
      this.recent.set(room, this.db.prepare(`
        SELECT * FROM turns WHERE room = ? AND answer IS NOT NULL
        ORDER BY created DESC, id DESC LIMIT ?
      `).all(room, RECENT + BATCH));
    }
    return this.recent.get(room);
  }

  recall(message, query, allowedUsers) {
    this.purge();
    const room = message.roomId;
    const selected = new Map();
    const add = row => {
      if (row && (!allowedUsers || allowedUsers.has(row.userId))) selected.set(row.id, row);
    };
    this.history(room).forEach(add);
    // Include the speaker's recent notes even for an indirect follow-up.
    this.db.prepare(`
      SELECT * FROM turns WHERE room = ? AND userId = ? AND answer IS NULL
      ORDER BY created DESC, id DESC LIMIT 4
    `).all(room, message.author.id).forEach(add);
    const match = searchQuery(query);
    if (match) {
      this.db.prepare(`
        SELECT turns.* FROM search JOIN turns ON turns.id = search.rowid
        WHERE search MATCH ? AND room = ? ORDER BY rank, created DESC LIMIT 8
      `).all(match, room).forEach(add);
    }
    const target = message.reference?.messageId;
    if (target) {
      add(this.db.prepare('SELECT * FROM turns WHERE room = ? AND (questionId = ? OR answerId = ?)')
        .get(room, target, target));
    }
    return [...selected.values()].sort((a, b) => a.created - b.created || a.id - b.id);
  }

  async save(message, answerId, question, answer) {
    this.purge();
    const room = message.roomId;
    const created = message.createdTimestamp ?? this.now();
    if (created <= this.now() - RETENTION) return;
    this.db.prepare(`
      INSERT OR IGNORE INTO turns(room, created, userId, username, questionId, answerId, parentId, question, answer)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(room, created, message.author.id, message.author.username, message.id, answerId ?? null,
      message.reference?.messageId ?? null, clip(question, 4000), clip(answer, 8000));
    this.recent.delete(room);
    this.flush();
    if (this.summarizing.has(room)) return;
    this.summarizing.add(room);
    try {
      while (!this.closed && this.history(room).length >= RECENT + BATCH) await this.compact(room);
    } finally {
      this.summarizing.delete(room);
    }
  }

  async compact(room) {
    const batch = this.db.prepare(`
      SELECT questionId, question, answer FROM turns WHERE room = ? AND answer IS NOT NULL
      ORDER BY created, id LIMIT ?
    `).all(room, BATCH);
    let notes;
    try {
      // Exclude platform account and message metadata from summarization.
      notes = await this.summarize(batch.map(({ question, answer }) => ({ question, answer })));
      if (!Array.isArray(notes) || notes.length !== batch.length ||
          !notes.every(note => typeof note === 'string')) throw new Error('Invalid summaries');
    } catch (error) {
      // Don't retry a failed paid request or let raw transcripts pile up.
      reportError('Memory summary failed. Keeping short question excerpts.', error);
      notes = batch.map(row => row.question);
    }

    if (this.closed) return;
    const update = this.db.prepare(`
      UPDATE turns SET question = ?, answer = NULL WHERE questionId = ? AND answer IS NOT NULL RETURNING id, username
    `);
    const discard = this.db.prepare('DELETE FROM turns WHERE questionId = ?');
    const index = this.db.prepare('INSERT INTO search(rowid, terms) VALUES (?, ?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      batch.forEach(({ questionId, question }, i) => {
        // Keep explicit, short first-person preferences verbatim. A generated
        // summary must never be promoted to a user-authored preference.
        let note = clip(notes[i].trim(), 320);
        if (extractPreference(question) === question) note = question;
        else if (extractPreference(note)) note = '';
        if (!note) return discard.run(questionId);
        // Never recreate an exchange forgotten while the request was in flight.
        const row = update.get(note, questionId);
        if (row) index.run(row.id, words(row.username + ' ' + note).join(' '));
      });
      this.db.exec('COMMIT');
      this.recent.delete(room);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.flush();
  }

  own(message, { targetId, query, limit } = {}) {
    this.purge();
    if (limit != null && (!Number.isSafeInteger(limit) || limit <= 0)) return [];
    const terms = query ? [...new Set(topicWords(query).filter(term => !filler.has(term)))] : [];
    if (query && !terms.length) return [];
    const args = [message.roomId, message.author.id];
    let sql = 'SELECT * FROM turns WHERE room = ? AND userId = ?';
    if (targetId != null) {
      sql += ' AND (questionId = ? OR answerId = ?)';
      args.push(targetId, targetId);
    }
    const rows = [];
    for (const row of this.db.prepare(sql + ' ORDER BY created DESC, id DESC').iterate(...args)) {
      if (terms.length) {
        const tokens = new Set(topicWords(row.question + ' ' + (row.answer ?? '')));
        if (!terms.every(term => tokens.has(term))) continue;
      }
      rows.push(row);
      if (rows.length === limit) break;
    }
    return rows;
  }

  forgetSelected(message, questionIds) {
    this.purge();
    if (!Array.isArray(questionIds) && !(questionIds instanceof Set)) return 0;
    const ids = [...questionIds].filter(id => typeof id === 'string' && id);
    if (!ids.length) return 0;
    const room = message.roomId;
    // A single statement keeps the FTS deletion trigger in the same transaction
    // and avoids SQLite's bound-parameter limit for large selections.
    const result = this.db.prepare(`
      DELETE FROM turns WHERE room = ? AND userId = ?
      AND questionId IN (SELECT value FROM json_each(?))
    `).run(room, message.author.id, JSON.stringify(ids));
    if (result.changes) { this.recent.delete(room); this.flush(); }
    return result.changes;
  }

  remove(message) {
    const room = message.roomId;
    const result = this.db.prepare('DELETE FROM turns WHERE room = ? AND (questionId = ? OR answerId = ?)')
      .run(room, message.id, message.id);
    if (result.changes) { this.recent.delete(room); this.flush(); }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.ownsDb) this.db.close();
  }
}

module.exports = { ChannelMemory, RETENTION, RECENT, BATCH };
