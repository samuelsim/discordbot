'use strict';

// Keep spontaneous replies short and plain. Drop links, pings and commands
// rather than posting a rewritten version of the model's suggestion.
function safeText(value, limit) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/gu, ' ');
  if (!text || text.length > limit) return null;
  const normalized = text.normalize('NFKC');
  if (/^[!/$]|[@<>`\p{Cc}\p{Cf}]|:\/\/|\]\(|\b[\w-]+\.[a-z]{2,}\b/iu.test(normalized)) return null;
  return text;
}

function createProactive({
  decide, quietMs = 20_000, maxAgeMs = 180_000, cooldownMs = 900_000,
}) {
  const rooms = new Map();
  const cooldowns = new Map();
  let stopped = false;

  function clear(roomId) {
    const state = rooms.get(roomId);
    if (!state) return;
    rooms.delete(roomId);
    clearTimeout(state.expiry);
    clearTimeout(state.quiet);
    state.controller?.abort();
  }

  function eligible(msg) {
    try {
      const age = Date.now() - msg.createdTimestamp;
      return Number.isSafeInteger(msg.createdTimestamp) && age >= -5000 && age < maxAgeMs && msg.eligible() === true;
    } catch {
      return false;
    }
  }

  async function settle(roomId, state) {
    const { messages } = state;
    const current = () => rooms.get(roomId) === state && messages.every(eligible);
    try {
      if (!current()) return;
      // Start the cooldown even for a decision to stay silent or an API error.
      cooldowns.set(roomId, Date.now() + cooldownMs);
      state.controller = new AbortController();
      // Fetch only opted-in messages, only after a quiet burst qualifies.
      const conversation = [];
      for (const msg of messages) {
        if (!current()) return;
        const text = msg.readText ? safeText(await msg.readText(), 600) : msg.content;
        if (!text || !current()) return;
        conversation.push({ speaker: msg.author.username, text });
      }
      const latest = messages.at(-1);
      const answer = await decide({
        userId: latest.author.id,
        conversation,
        signal: state.controller.signal,
      });
      const content = safeText(answer, 280);
      if (content && current()) await latest.reply({ content });
    } catch {
      // Optional participation fails silently. Never log messages or provider errors.
    } finally {
      state.controller = undefined;
      if (rooms.get(roomId) === state) clear(roomId);
    }
  }

  function observe(msg) {
    if (stopped) return;
    const { roomId } = msg;
    const previous = rooms.get(roomId);
    if (previous?.controller) clear(roomId);
    if (Date.now() < (cooldowns.get(roomId) ?? 0)) return;
    const content = msg.readText ? undefined : safeText(msg.content, 600);
    if (!roomId || !msg.id || (!msg.readText && !content) || !msg.author?.id || !eligible(msg)) return clear(roomId);
    const messages = previous?.controller ? [] : previous?.messages ?? [];
    if (messages.some(m => m.id === msg.id)) return clear(roomId);
    clear(roomId);
    const recent = [...messages.filter(eligible).slice(-7), { ...msg, content }];
    const state = { messages: recent };
    rooms.set(roomId, state);
    const expiresIn = Math.min(...recent.map(m => m.createdTimestamp)) + maxAgeMs - Date.now();
    state.expiry = setTimeout(() => clear(roomId), expiresIn);
    state.expiry.unref?.();
    if (new Set(recent.map(m => m.author.id)).size >= 2) {
      state.quiet = setTimeout(() => void settle(roomId, state), quietMs);
      state.quiet.unref?.();
    }
  }

  function remove({ roomId, id }) {
    if (rooms.get(roomId)?.messages.some(m => m.id === id)) clear(roomId);
  }

  function stop() {
    stopped = true;
    for (const roomId of rooms.keys()) clear(roomId);
    cooldowns.clear();
  }

  return { observe, remove, clear, stop };
}

module.exports = { createProactive };
