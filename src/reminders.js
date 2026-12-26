'use strict';

const { reportError } = require('./errors');

const MINUTE = 60_000;
const UNITS = { m: MINUTE, h: 60 * MINUTE, d: 1440 * MINUTE, w: 10080 * MINUTE };
const MAX_DELAY = 30 * UNITS.d;
const POLL = 10_000;
const HELP = 'Try “remind me in 20 minutes to check the oven”. Use 1 minute to 30 days and a short task without links or mentions.';
const EMPTY = 'You have no matching reminders here.';

function timestamp(due) { return '<t:' + Math.floor(due / 1000) + ':f>'; }

function parse(text) {
  const line = text.trim().replace(/\s+/gu, ' ').replace(/^please[, ]+/i, '');
  if (/^show my reminders[?!.]*$/i.test(line)) return { action: 'list' };
  if (/^cancel my reminders[!.]*$/i.test(line)) return { action: 'clear' };
  const cancel = line.match(/^cancel (?:my )?reminder #?(\d+)[!.]*$/i);
  if (cancel) return { action: 'cancel', id: cancel[1] };
  // Leave conversational recall (e.g. “remind me what I said”) to chat.
  if (!/^remind\b/i.test(line) || /^remind me (?:what|why|when|where|how|who|which|whether|if)\b/i.test(line)) return null;
  const match = line.match(/^remind me in (\d+) *(m(?:in(?:ute)?s?)?|h(?:rs?|ours?)?|d(?:ays?)?|w(?:eeks?)?) to (.+)$/i);
  if (!match) return { action: 'help' };
  const delay = Number(match[1]) * UNITS[match[2][0].toLowerCase()];
  const task = match[3];
  const unsafe = /[@<>\x60\p{Cc}\p{Cf}]|:\/\/|\b(?:https?|ftp|mailto|data):|\]\s*\(|[\p{L}\d-][.。]\p{L}{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu;
  if (delay < MINUTE || delay > MAX_DELAY || task.length > 400 || unsafe.test(task.normalize('NFKC'))) {
    return { action: 'help' };
  }
  return { action: 'schedule', delay, task };
}

class Reminders {
  constructor(db, send, now = Date.now) {
    this.db = db;
    this.send = send;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, roomId TEXT NOT NULL, channelId TEXT NOT NULL,
        userId TEXT NOT NULL, questionId TEXT NOT NULL UNIQUE, answerId TEXT,
        text TEXT NOT NULL, due INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reminders_due ON reminders(due);
      CREATE INDEX IF NOT EXISTS reminders_user ON reminders(roomId, userId);
    `);
    this.purge();
    this.timer = setInterval(() => this.tick(), POLL);
    this.timer.unref();
  }

  purge() {
    this.db.prepare('DELETE FROM reminders WHERE expires < ?').run(this.now());
  }

  async tick() {
    if (this.closed || this.running) return;
    this.running = true;
    try {
      this.purge();
      // Claim one at a time before delivery. A missed acknowledgement must
      // never replay a mention, and other queued tasks can still be cancelled.
      for (let i = 0; i < 5 && !this.closed; i++) {
        const claimed = this.db.prepare(`
          DELETE FROM reminders WHERE id = (SELECT id FROM reminders
            WHERE due <= ? AND expires >= ? ORDER BY due, id LIMIT 1)
          RETURNING id, answerId, roomId, channelId, userId, questionId, text
        `).get(this.now(), this.now());
        if (!claimed) break;
        const { id, answerId, ...row } = claimed;
        const controller = new AbortController();
        this.active = { id, answerId, ...row, controller };
        try { await this.send(row, controller.signal); }
        catch (error) { reportError('Reminder delivery failed', error); }
        finally { this.active = undefined; }
      }
    } catch (error) {
      reportError('Reminder check failed', error);
    } finally {
      this.running = false;
    }
  }

  request(msg) {
    if (this.closed || msg.platform !== 'discord' || !msg.roomId || !msg.channelId ||
        !msg.id || !msg.author?.id || (msg.authorized && !msg.authorized())) return null;
    const intent = parse(msg.content);
    if (!intent) return null;
    if (!msg.canRead?.()) return { text: 'You need permission to read this channel’s history to use reminders.' };
    if (intent.action === 'help') return { text: HELP };
    this.purge();
    const scope = [msg.roomId, msg.author.id];
    if (intent.action === 'list') {
      const rows = this.db.prepare(`
        SELECT id, due FROM reminders WHERE roomId = ? AND userId = ? ORDER BY due, id LIMIT 21
      `).all(...scope);
      if (!rows.length) return { text: EMPTY };
      // A public channel should not receive a transcript of old tasks.
      const lines = rows.slice(0, 20).map(row => '#' + row.id + ' · ' + timestamp(row.due));
      if (rows.length > 20) lines.push('Showing your next 20 reminders.');
      lines.push('To cancel one, say “cancel reminder ' + rows[0].id + '”.');
      return { text: lines.join('\n') };
    }
    if (intent.action === 'clear' || intent.action === 'cancel') {
      const count = this.revoke(msg, intent.id);
      return { text: count ? 'Cancelled ' + count + (count === 1 ? ' reminder.' : ' reminders.') : EMPTY };
    }

    const now = this.now();
    const due = now + intent.delay;
    const expires = Math.min(due + UNITS.h, now + MAX_DELAY + POLL);
    const result = this.db.prepare(`
      INSERT INTO reminders(roomId, userId, channelId, questionId, text, due, expires)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(questionId) DO NOTHING
    `).run(...scope, msg.channelId, msg.id, intent.task, due, expires);
    if (!result.changes) return { text: 'That reminder is already scheduled.' };
    const id = result.lastInsertRowid;
    const availability = expires === due + UNITS.h ? 'if I’m online or back within an hour.' : 'if I’m online.';
    return {
      text: 'Reminder #' + id + ' is set for ' + timestamp(due) + '. I’ll reply here ' + availability,
      sent: answerId => {
        if (!this.closed && answerId) this.db.prepare('UPDATE reminders SET answerId = ? WHERE id = ?').run(answerId, id);
      },
    };
  }

  // A claim may still be checking Discord permissions when a cancellation arrives.
  cancelActive(roomId, matches) {
    const job = this.active;
    if (job?.roomId !== roomId || job.controller.signal.aborted || !matches(job)) return 0;
    job.controller.abort();
    return 1;
  }

  remove(msg) {
    if (this.closed || !msg.roomId || !msg.id) return 0;
    const active = this.cancelActive(msg.roomId, row => row.questionId === msg.id || row.answerId === msg.id);
    return active + this.db.prepare('DELETE FROM reminders WHERE roomId = ? AND (questionId = ? OR answerId = ?)')
      .run(msg.roomId, msg.id, msg.id).changes;
  }

  revoke(msg, id = null) {
    if (this.closed || !msg.roomId || !msg.author?.id) return 0;
    const active = this.cancelActive(msg.roomId, row => row.userId === msg.author.id && (id === null || row.id === Number(id)));
    return active + this.db.prepare('DELETE FROM reminders WHERE roomId = ? AND userId = ? AND (? IS NULL OR id = ?)')
      .run(msg.roomId, msg.author.id, id, id).changes;
  }

  close() {
    this.closed = true;
    this.active?.controller.abort();
    clearInterval(this.timer);
  }
}

function matchesReminder(content, task) {
  const intent = parse(content);
  return intent?.action === 'schedule' && intent.task === task;
}

module.exports = { Reminders, matchesReminder };
