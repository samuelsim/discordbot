'use strict';

const { DatabaseSync } = require('node:sqlite');

const LIFETIME = 30 * 86_400_000;
const CONFIRM_WINDOW = 120_000;
const NO_PLAN = 'There’s no active plan here. Try “start a plan for dinner on Friday”.';
const labels = new Map([
  ['join', 'mark you as going'], ['maybe', 'mark you as maybe'], ['leave', 'remove your RSVP'],
  ['edit', 'change the plan'], ['start', 'start a plan'], ['close', 'close the plan and clear its RSVPs'],
]);

// Other wording can be proposed by the model, but accepting a proposal
// always requires a separate human message.
function parse(text) {
  const line = text.trim().replace(/\s+/g, ' ').replace(/^please[, ]+/i, '');
  if (/^(?:(?:show|view)(?: me)? (?:the |our |my )?(?:group )?plan|plan status|what(?:’s|'s| is) the plan)[?!.]*$/i.test(line)) {
    return { action: 'show' };
  }
  const command = line.replace(/[.!]+$/, '').replace(/’/g, "'").toLowerCase();
  if (/^confirm (?:the )?plan(?: change)?$/.test(command)) return { action: 'confirm' };
  if (/^cancel (?:the )?plan(?: change)?$/.test(command)) return { action: 'cancel' };
  if (/^(?:i(?:'m| am) in|count me in|join (?:the |our )?plan)$/.test(command)) return { action: 'join' };
  if (/^(?:i might join|mark me (?:as )?maybe|maybe for the plan)$/.test(command)) return { action: 'maybe' };
  if (/^(?:i(?:'m| am) out|count me out|leave (?:the |our )?plan)$/.test(command)) return { action: 'leave' };
  if (/^close (?:the |our |my )?plan$/.test(command)) return { action: 'close' };
  const match = line.match(/^(start|create|edit|update) (?:a |the |our |my )?(?:group )?plan(?:\s*:\s*| (?:for|to) )(.+)$/i);
  if (!match) return null;
  return { action: /^(start|create)$/i.test(match[1]) ? 'start' : 'edit', details: match[2] };
}

function clean(value) {
  return String(value ?? '').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().replaceAll('@', '＠').replaceAll('<', '＜').replaceAll('>', '＞')
    .replaceAll('\x60', '’').replaceAll('*', '＊').replaceAll('|', '｜');
}

function board(plan) {
  const lines = [plan.details, 'Organized by ' + plan.ownerName];
  for (const [status, title] of [['join', 'Going'], ['maybe', 'Maybe']]) {
    const names = plan.members.filter(m => m.status === status).map(m => m.name);
    const shown = names.slice(0, 12).join(', ');
    lines.push(title + ' (' + names.length + ')' + (shown ? ' · ' + shown : '') +
      (names.length > 12 ? ' and ' + (names.length - 12) + ' more' : ''));
  }
  lines.push('Tell me “count me in”, “mark me as maybe” or “count me out”.');
  return lines.join('\n');
}

class GroupPlans {
  constructor(filename, now = Date.now, flush = () => {}) {
    this.flush = flush;
    this.ownsDb = !(filename instanceof DatabaseSync);
    this.db = this.ownsDb ? new DatabaseSync(filename) : filename;
    this.now = now;
    this.pending = new Map();
    // One atomic row per room. Closing the plan clears its roster too.
    this.db.exec('CREATE TABLE IF NOT EXISTS plans_rooms (room TEXT PRIMARY KEY, expires INTEGER NOT NULL, data TEXT NOT NULL)');
    this.purge();
    this.timer = setInterval(() => {
      try { this.purge(); } catch { console.error('Plan cleanup failed.'); }
    }, 60_000);
    this.timer.unref();
  }

  purge() {
    const now = this.now();
    if (this.db.prepare('DELETE FROM plans_rooms WHERE expires <= ?').run(now).changes) this.flush();
    for (const [key, proposal] of this.pending) {
      if (proposal.expires <= now) this.pending.delete(key);
    }
  }

  get(room) {
    this.purge();
    const row = this.db.prepare('SELECT data FROM plans_rooms WHERE room = ?').get(room);
    return row ? JSON.parse(row.data) : null;
  }

  write(room, plan) {
    this.db.prepare('INSERT OR REPLACE INTO plans_rooms VALUES (?, ?, ?)')
      .run(room, plan.expires, JSON.stringify(plan));
    this.flush();
  }

  publish(room, plan) {
    plan.revision++;
    this.write(room, plan);
    return {
      text: board(plan), boardId: plan.boardId, board: true,
      sent: id => {
        const current = this.get(room);
        if (current?.source === plan.source && current.revision === plan.revision && id) {
          current.boardId = String(id);
          this.write(room, current);
        }
      },
    };
  }

  end(room, plan) {
    this.db.prepare('DELETE FROM plans_rooms WHERE room = ?').run(room);
    this.flush();
    for (const [key, pending] of this.pending) {
      if (pending.room === room) this.pending.delete(key);
    }
    return { text: 'The plan is closed and I’ve cleared its RSVPs.', boardId: plan.boardId };
  }

  request(msg, text, canRead, suggestion) {
    const room = msg.roomId;
    if (!room || !msg.author?.id || !msg.id) return null;
    const user = String(msg.author.id);
    const key = JSON.stringify([room, user]);
    const intent = suggestion ?? parse(text);
    const pending = this.pending.get(key);
    this.pending.delete(key);
    if (!intent) return null;
    if (!canRead()) return { text: 'You need permission to read this room’s history to use its plan.' };
    const plan = this.get(room);
    const target = msg.reference?.messageId;
    let action = intent.action;
    let details = clean(intent.details);
    let source = String(msg.id);
    const version = plan ? [plan.source, plan.revision].join('/') : '';
    if (!suggestion && (action === 'confirm' || action === 'cancel')) {
      if (!pending?.promptId || pending.expires <= this.now() || pending.version !== version ||
          pending.source === source || (target && String(target) !== pending.promptId)) {
        return { text: 'There’s no matching pending plan change. Please ask again.' };
      }
      if (action === 'cancel') return { text: 'I’ve cancelled the proposed change.' };
      ({ action, details, source } = pending);
    }

    if (action === 'show') return { text: plan ? board(plan) : NO_PLAN };
    if (!labels.has(action)) return { text: 'Please tell me what you want to change about the plan.' };
    if (action === 'start' && plan) return { text: 'There’s already a plan here. Ask me to show the plan.' };
    if (!plan && action !== 'start') return { text: NO_PLAN };
    if ((action === 'edit' || action === 'close') && plan.owner !== user) {
      return { text: 'Only the organizer can change or close this plan.' };
    }
    if ((action === 'start' || action === 'edit') && (!details || details.length > 450)) {
      return { text: 'Please give me plan details in 1 to 450 characters.' };
    }
    if (suggestion) {
      const proposal = { action, details, room, source, version, expires: this.now() + CONFIRM_WINDOW };
      this.pending.set(key, proposal);
      const subject = action === 'start' || action === 'edit' ? details : plan.details;
      return {
        text: 'Should I ' + labels.get(action) + ' for “' + subject +
          '”? Say “confirm plan” within two minutes or “cancel plan”.',
        sent: id => { if (id) proposal.promptId = String(id); },
      };
    }

    const name = clean(msg.author.username).slice(0, 40).toWellFormed() || 'Member';
    if (action === 'start') {
      return this.publish(room, {
        source, details, owner: user, ownerName: name, revision: 0, expires: this.now() + LIFETIME,
        members: [{ user, name, source, status: 'join' }],
      });
    }
    if (action === 'close') return this.end(room, plan);
    if (action === 'edit') {
      plan.details = details;
      plan.editSource = source;
    } else {
      plan.members = plan.members.filter(m => m.user !== user);
      if (action !== 'leave') plan.members.push({ user, name, source, status: action });
    }
    return this.publish(room, plan);
  }

  // Consent withdrawal targets the speaker. A message deletion only affects
  // the current source, so deleting an older RSVP cannot undo a newer one.
  revoke(msg) { return this.withdraw(msg, true); }
  remove(msg) { return this.withdraw(msg, false); }

  withdraw(msg, byUser) {
    const room = msg.roomId;
    if (!room || !(byUser ? msg.author?.id : msg.id)) return null;
    const user = String(msg.author?.id);
    const id = String(msg.id);
    for (const [key, item] of this.pending) {
      if (item.room === room && (byUser ? key === JSON.stringify([room, user]) :
        item.source === id || item.promptId === id)) this.pending.delete(key);
    }
    const plan = this.get(room);
    if (!plan) return null;
    if (byUser ? plan.owner === user : [plan.source, plan.editSource, plan.boardId].includes(id)) {
      const result = this.end(room, plan);
      return !byUser && id === plan.boardId ? null : result;
    }
    const before = plan.members.length;
    plan.members = plan.members.filter(m => byUser ? m.user !== user : m.source !== id);
    return plan.members.length === before ? null : this.publish(room, plan);
  }

  close() {
    clearInterval(this.timer);
    this.pending.clear();
    if (this.ownsDb) this.db.close();
  }
}

module.exports = { GroupPlans, isPlanRequest: text => Boolean(parse(text)) };
