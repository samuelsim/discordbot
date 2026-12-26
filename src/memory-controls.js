'use strict';

const { parseMemoryIntent } = require('./memory-intent');
const { reportError } = require('./errors');

const BASIC_POLICY = 'I remember exchanges with me for up to 30 days here, nya~ Older exchanges become short notes. Others here can ask about them. I only process messages addressed to me. Ask what I remember about you, or tell me what to forget.';
const POLICY = 'I remember exchanges with me for up to 30 days in this channel, nya~ Older exchanges become short notes. People here can ask about them. When needed, I can send recent ordinary chat to OpenAI for a reply without adding it to my saved memory. Ask what I remember about you, or tell me what to forget. Forgetting here leaves the original messages in place.';
const CLARIFY = 'I can forget your own exchanges here. Tell me a topic, reply to a message with “forget this”, or say “forget everything about me”.';
const NO_MATCH = 'I couldn’t find a matching exchange of yours in this channel. Try a keyword you used, or reply to the original message and ask me to forget it.';
const CANCEL = 'I’ll keep your saved exchanges as they are, nya~';
const CONFIRM = 'Mention me with “yes, forget it” within two minutes, or say “no, keep it”.';
const WINDOW = 120_000;

function key(msg) {
  return [msg.roomId, msg.author.id].join('/');
}

function describe(rows) {
  if (!rows.length) return 'I don’t remember a matching exchange with you here from the past 30 days, nya~';
  // Only quote the speaker’s own words or a short note. Avoid pinging users,
  // embedding shared links, or reposting long text into a public channel.
  const lines = rows.slice(0, 5).map(row => {
    const date = new Date(row.created).toISOString().slice(0, 10);
    const text = row.question.replace(/\s+/g, ' ').replace(/https?:\/\/\S+/gi, '[link]')
      .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{16,}/g, '[redacted]')
      .replaceAll('`', '’').replaceAll('@', '＠');
    const excerpt = text.length > 180 ? text.slice(0, 179).toWellFormed() + '…' : text;
    return '• ' + date + (row.answer === null ? ' · Note ' : ' · You said ') + '`' + excerpt + '`';
  });
  const more = rows.length > 5 ? '\nAsk me about a specific topic to narrow it down.' : '';
  return 'Here’s what I remember from your exchanges here in the past 30 days, nya~\n' + lines.join('\n') + more;
}

function createMemoryControls(memory, active) {
  const proposals = new Map();

  function drop(id) {
    clearTimeout(proposals.get(id)?.timer);
    proposals.delete(id);
  }

  function erase(msg, ids) {
    const count = memory.forgetSelected(msg, ids);
    if (!count) return 'Those exchanges are no longer in my memory here, nya~';
    for (const current of active.values()) {
      if (current.roomId === msg.roomId && current.historyIds?.some(id => ids.has(id))) {
        current.cancel();
      }
    }
    return 'I’ve forgotten ' + count + ' of your saved exchanges here, nya~ The original messages are unchanged.';
  }

  function choose(msg, intent, canRead, suggested) {
    const id = key(msg);
    const pending = proposals.get(id);
    const action = intent?.action;
    const target = msg.reference?.messageId;
    if (!suggested && (action === 'confirm' || action === 'cancel')) {
      if (!pending?.promptId || Date.now() >= pending.expires) {
        drop(id);
        return /forget|keep it/i.test(msg.content) ? 'There’s no pending memory change here, nya~' : null;
      }
      if (action === 'cancel') {
        drop(id);
        return CANCEL;
      }
      // A casual "yes" is valid only as a direct reply to our question.
      if ((target && target !== pending.promptId) || (!target && !/\b(?:forget|delete|erase)\b/i.test(msg.content))) {
        return CONFIRM;
      }
      drop(id);
      return erase(msg, pending.ids);
    }
    drop(id);
    if (!action) return null;
    if (action === 'policy') return msg.readChannel ? POLICY : BASIC_POLICY;
    if (action === 'recall') {
      if (!canRead()) return 'I need you to have Read Message History in this channel before I can show past exchanges.';
      if (suggested) return 'My recap is visible in this channel. Ask “What do you remember about me?” to show it, nya~';
      return describe(memory.own(msg, { query: intent.topic, limit: 6 }));
    }
    if (action === 'reference' && !target) return CLARIFY;
    if (action === 'topic' && !intent.topic?.trim()) return CLARIFY;
    if (!['last', 'reference', 'topic', 'all'].includes(action)) return CLARIFY;

    const current = active.get(msg.author.id);
    const direct = !suggested && !/[?？]|\b(?:could|would|can|will) you\b/i.test(msg.content);
    if (direct && current?.roomId === msg.roomId && (action === 'last' ||
        (action === 'reference' && [current.questionId, current.answerId].includes(target)))) {
      current.cancel();
      return 'I cancelled that request and won’t save it, nya~';
    }
    const options = { last: { limit: 1 }, reference: { targetId: target }, topic: { query: intent.topic } };
    const rows = memory.own(msg, options[action]);
    if (!rows.length) return NO_MATCH;
    const ids = new Set(rows.map(row => row.questionId));
    if (direct && (action === 'last' || action === 'reference')) return erase(msg, ids);

    const count = ids.size + (ids.size === 1 ? ' saved exchange' : ' saved exchanges');
    const scope = action === 'all' ? 'all ' + count + ' of yours' : count + ' of yours matching that request';
    // Reserve the selection before sending the prompt. A late reply
    // must not re-arm a cancelled, edited or superseded request.
    const timer = setTimeout(() => drop(id), WINDOW);
    timer.unref();
    const selection = { ids, sourceId: msg.id, expires: Date.now() + WINDOW, timer };
    proposals.set(id, selection);
    return {
      text: 'Should I forget ' + scope + ' in this channel? I’ll remove each whole exchange, including my reply. ' + CONFIRM,
      sent(promptId) {
        if (proposals.get(id) === selection) selection.promptId = promptId;
      },
    };
  }

  return {
    request(msg, text, canRead, suggestion) {
      try {
        // A model may propose a selection, never authorize its deletion.
        const result = choose(msg, suggestion || parseMemoryIntent(text), canRead, Boolean(suggestion));
        return typeof result === 'string' ? { text: result } : result;
      } catch (error) {
        reportError('Memory control failed', error);
        return { text: 'I couldn’t complete that memory request. Please ask the bot owner for help.' };
      }
    },
    revoke(msg) {
      drop(key(msg));
      const ids = new Set(memory.own(msg).map(row => row.questionId));
      if (ids.size) erase(msg, ids);
    },
    remove(msg) {
      for (const [id, proposal] of proposals) {
        if (proposal.sourceId === msg.id || proposal.promptId === msg.id) drop(id);
      }
    },
  };
}

module.exports = { createMemoryControls };
