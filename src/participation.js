'use strict';

const { createProactive } = require('./proactive');

const NOTICE = 'With two or more opted-in speakers, I can send recent messages from those speakers here to OpenAI to decide whether to join in. I keep this context in memory for up to three minutes. A restart resets all opt-ins.';
const DISABLED = 'Proactive replies are off here. A moderator can ask me to enable proactive replies.';

function permitted(check) {
  try { return check?.() === true; }
  catch { return false; }
}

function createParticipation({ decide }) {
  const engine = createProactive({ decide });
  const rooms = new Map();
  let stopped = false;

  // Only the adapter can supply a direct request and the speaker's permissions.
  function request(msg) {
    if (stopped) return null;
    const { roomId, author } = msg;
    engine.clear(roomId);
    const command = msg.content.trim().toLowerCase();
    const members = rooms.get(roomId);
    if (command === 'enable proactive replies' || command === 'disable proactive replies') {
      if (!permitted(msg.canManage)) return { text: 'Only a channel moderator can change this setting.' };
      if (command === 'disable proactive replies') {
        rooms.delete(roomId);
        return { text: 'Proactive replies are off here. I’ve cleared everyone’s opt-in for this channel.' };
      }
      if (!members) rooms.set(roomId, new Set());
      return { text: 'Proactive replies are enabled here. ' + NOTICE + ' Mention me with “opt in to proactive replies” to participate.' };
    }
    if (command === 'opt out of proactive replies') {
      members?.delete(author.id);
      return { text: 'You’re opted out of proactive replies in this channel.' };
    }
    if (command === 'opt in to proactive replies') {
      if (!members) return { text: DISABLED };
      if (!permitted(msg.canRead)) return { text: 'You need Read Message History to opt in here.' };
      members.add(author.id);
      return { text: 'You’re opted in here. ' + NOTICE + ' Mention me with “opt out of proactive replies” to leave.' };
    }
    if (command === 'proactive status') {
      if (!members) return { text: DISABLED };
      const status = members.has(author.id) ? 'in' : 'out';
      return { text: 'Proactive replies are enabled here. You’re opted ' + status + '. ' + NOTICE };
    }
    return null;
  }

  function observe(msg) {
    if (stopped) return;
    const { roomId } = msg;
    const id = msg.author?.id;
    const eligible = () => !stopped && rooms.get(roomId)?.has(id) && permitted(msg.canRead);
    if (!eligible()) return engine.clear(roomId);
    engine.observe({ ...msg, eligible });
  }

  function stop() {
    stopped = true;
    rooms.clear();
    engine.stop();
  }

  return { request, observe, remove: engine.remove, clear: engine.clear, stop };
}

module.exports = { createParticipation };
