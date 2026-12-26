'use strict';

const { reportError } = require('./errors');

const INTERVAL = 8_000;
const LABELS = {
  waiting: '🐾 Waiting for OpenAI…',
  thinking: '🐾 Still thinking, nya~',
  searching: '🔎 Searching the web…',
  reading: '📖 Reading recent channel messages…',
  drawing: '🎨 Creating your image…',
  writing: '✍️ Writing my reply…',
};

function status(stage, elapsed, activity) {
  const seconds = Math.floor(elapsed / 1000);
  const time = seconds < 60 ? seconds + 's'
    : Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
  const lines = ['**' + LABELS[stage] + '** · `' + time + ' elapsed`'];
  // Short tool calls may begin and end between two Discord edits.
  const tools = [];
  if (activity.has('searching') && stage !== 'searching') tools.push('Web search');
  if (activity.has('reading') && stage !== 'reading') tools.push('Channel context');
  if (tools.length) lines.push('-# ' + tools.join(' · '));
  if (seconds >= 60) lines.push('-# To stop, mention me and say “cancel this request”.');
  return lines.join('\n');
}

async function withProgress(pending, current, generate, args) {
  const { signal } = current;
  signal.throwIfAborted();
  const start = Date.now();
  let stage = 'waiting';
  const activity = new Set();
  let editing;
  let warned = false;

  function onProgress(next) {
    if (!Object.hasOwn(LABELS, next) || signal.aborted) return;
    stage = next;
    activity.add(next);
  }

  async function refresh() {
    try {
      await pending.edit({ content: status(stage, Date.now() - start, activity) });
    } catch (error) {
      if (error?.code === 10008 || error?.code === 10003) {
        // Discord removed the placeholder or channel before the gateway event.
        current.deleted = true;
        current.cancel();
      } else if (!warned && !signal.aborted) {
        warned = true;
        reportError('Progress edit failed', error);
      }
    }
  }

  // Never queue up message edits behind a slow or rate-limited Discord request.
  const timer = setInterval(() => {
    if (editing || signal.aborted) return;
    editing = refresh().finally(() => { editing = undefined; });
  }, INTERVAL);
  timer.unref();
  const stop = () => clearInterval(timer);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await generate({ ...args, signal, onProgress });
  } finally {
    stop();
    signal.removeEventListener('abort', stop);
    // A slow progress edit must finish before the answer or an error is sent.
    await editing;
  }
}

module.exports = { withProgress };
