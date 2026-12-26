'use strict';

const { reportError } = require('./errors');

// Serialize changes and their visible edits together so a slow edit can't
// undo a newer RSVP. Other rooms and OpenAI calls run independently.
function createPlanControls(plans) {
  const queues = new Map();
  function enqueue(msg, run) {
    const prior = queues.get(msg.roomId);
    const job = (prior || Promise.resolve()).then(run);
    const tail = job.catch(() => {}).finally(() => {
      if (queues.get(msg.roomId) === tail) queues.delete(msg.roomId);
    });
    queues.set(msg.roomId, tail);
    return job;
  }

  async function display(msg, result, silent = false) {
    if (!result) return false;
    const { text, boardId, board, sent } = result;
    if (boardId && msg.editBoard) {
      try {
        await msg.editBoard(boardId, text, Boolean(board));
        sent?.(boardId);
        return true;
      } catch (error) {
        reportError('Plan board edit failed', error);
      }
    }
    if (silent) return false;
    const reply = await msg.reply({ content: text, board });
    sent?.(reply.id);
    return true;
  }

  return {
    request(msg) {
      return enqueue(msg, () => display(msg, plans.request(msg, msg.content, msg.canRead)));
    },
    rsvp(msg) {
      return enqueue(msg, async () => {
        if (!msg.canRead() || !msg.reference?.messageId ||
            plans.get(msg.roomId)?.boardId !== msg.reference.messageId) return false;
        return display(msg, plans.request(msg, msg.content, msg.canRead), true);
      });
    },
    remove(msg) {
      enqueue(msg, () => display(msg, plans.remove(msg), true))
        .catch(error => reportError('Plan cleanup failed', error));
    },
  };
}

module.exports = { createPlanControls };
