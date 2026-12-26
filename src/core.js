'use strict';

const { THINKING, help, conversation } = require('./conversation');
const { FAILURE, limitNotice, reportError } = require('./errors');
const { createMemoryControls } = require('./memory-controls');
const { withProgress } = require('./progress');
const { isPlanRequest } = require('./plans');
const { createPlanControls } = require('./plan-controls');
const { extractPreference, personalContext, mergePersonalContext } = require('./social');
const { catchUpIntent, prepareRecap } = require('./recap');
const { wrapped } = require('./wrapped');
const { createGame } = require('./game');
const { deliver } = require('./delivery');

const CANCEL_REQUEST = /^(?:please\s+)?(?:cancel (?:this|my|the) request|stop (?:generating|working on (?:this|it)))[.!]?$/i;

// Each adapter supplies authorized, normalized requests. Its event IDs must
// be stable and unique across rooms, including after a process restart.
function createKirara({ generate, memory, allowedUsers, plans, participation, reminders }) {
  const planner = plans && createPlanControls(plans);
  const game = createGame();
  const active = new Map();
  let stopped = false;
  const controls = createMemoryControls(memory, active);

  async function handle(message) {
    if (stopped || (message.authorized && !message.authorized())) return;
    const { author, canRead } = message;
    const request = { text: message.content, imageUrl: message.imageUrl };
    const local = participation?.request(message) ?? controls.request(message, request.text, canRead)
      ?? game.request(message) ?? reminders?.request(message);
    if (local) {
      const reply = await message.reply({ content: local.text });
      local.sent?.(reply.id);
      return;
    }
    if (/^(?:(?:show|give) (?:me |us )?)?(?:our )?group wrapped[.!?]*$/i.test(request.text)) {
      const content = canRead() ? wrapped(memory, message, allowedUsers)
        : 'You need permission to read this chat’s history for Group Wrapped.';
      return message.reply({ content });
    }
    if (CANCEL_REQUEST.test(request.text)) {
      const job = active.get(author.id);
      if (job?.roomId === message.roomId && !job.delivering) {
        job.cancel();
        return;
      }
      return message.reply({ content: 'I don’t have a pending request from you here, nya~' });
    }
    if (!request.imageUrl && (!request.text || /^(?:help|what can you do|how do i use (?:you|kirara))[?!.]*$/i.test(request.text))) {
      return message.reply({ content: help({ plans, reminders, participation }) });
    }
    if (planner && isPlanRequest(request.text)) return planner.request(message);
    if (active.has(author.id)) return;
    const recap = !request.imageUrl && catchUpIntent(request.text);
    if (recap && !canRead()) return message.reply({ content: 'You need permission to read this chat’s history for a recap.' });

    const controller = new AbortController();
    const { signal } = controller;
    const current = {
      questionId: message.id, roomId: message.roomId, signal,
      cancel: () => controller.abort(),
    };
    active.set(author.id, current);
    let pending;
    try {
      const preference = !request.imageUrl && extractPreference(request.text);
      if (preference) {
        if (!canRead()) return await message.reply({ content: 'You need permission to read this chat’s history to save a preference.' });
        const text = 'I’ll remember that for up to 30 days here, nya~ Others here can ask about it. Tell me to forget it anytime.';
        pending = await message.reply({ content: text });
        current.answerId = pending.id;
        signal.throwIfAborted();
        // The insert completes synchronously. Let people forget it immediately,
        // including while the previous batch of turns is still being summarized.
        const receipt = pending;
        memory.save(message, pending.id, preference, text).catch(async error => {
          reportError('Could not save preference', error);
          if (!stopped) await receipt.edit({ content: 'I couldn’t confirm that preference was saved. Please check what I remember.' });
        }).catch(error => reportError('Preference status failed', error));
        return;
      }
      pending = await message.reply({ content: THINKING[Math.floor(Math.random() * THINKING.length)] });
      current.answerId = pending.id;
      signal.throwIfAborted();
      const history = canRead() ? mergePersonalContext(
        memory.recall(message, request.text, allowedUsers), personalContext(memory, message, allowedUsers), memory
      ) : [];
      current.historyIds = history.flatMap(row => [row.questionId, row.answerId]).filter(Boolean);
      const args = { platform: message.platform, userId: author.id, input: conversation(history, message, request) };
      if (planner && canRead()) args.allowPlans = true;
      if (canRead() && message.readChannel) {
        args.readChannel = async () => {
          if (signal.aborted || !canRead()) throw new Error('Channel context unavailable');
          const context = await message.readChannel();
          if (signal.aborted || !canRead()) throw new Error('Channel context unavailable');
          return context;
        };
      }
      const run = recap ? async ({ onProgress, signal }) => {
        const { input } = await prepareRecap(message, history, signal, onProgress);
        if (!input.length) return { text: 'I don’t have enough recent conversation here to recap, nya~' };
        return generate({ platform: message.platform, userId: author.id, input, recap: true, onProgress, signal });
      } : generate;
      const result = await withProgress(pending, current, run, args);
      signal.throwIfAborted();
      if ((recap || result.usedChannel || history.length) && !canRead()) {
        await pending.edit({ content: 'I can’t share that context because your chat history access changed.' });
        return;
      }
      current.delivering = true;
      if (result.planRequest && plans) {
        const reply = plans.request(message, request.text, canRead, result.planRequest);
        await pending.edit({ content: reply.text });
        reply.sent?.(pending.id);
        return;
      }
      if (result.memoryRequest) {
        const reply = controls.request(message, request.text, canRead, result.memoryRequest);
        await pending.edit({ content: reply.text });
        reply.sent?.(pending.id);
        return;
      }
      const rest = await deliver(pending, result);
      pending = null;
      for (const part of rest) {
        if (part.trim() && !signal.aborted) await message.reply({ content: part });
      }
      console.log(new Date().toISOString(), result.images ? 'Image sent.' : 'Chat reply sent.');
      if (!recap && !result.usedChannel && !signal.aborted) {
        const question = request.imageUrl ? request.text + ' [image attached]' : request.text;
        const answer = result.images ? '[Image generated] ' + (result.text || '') : result.text;
        memory.save(message, current.answerId, question, answer)
          .catch(error => reportError('Could not save exchange', error));
      }
    } catch (error) {
      if (!signal.aborted) reportError('Request failed', error);
      if (pending && !current.deleted) {
        await pending.edit({ content: signal.aborted ? 'Request cancelled.' : limitNotice(error) ?? FAILURE });
      }
    } finally {
      active.delete(author.id);
    }
  }

  handle.revoke = message => {
    const job = active.get(message.author.id);
    if (job?.roomId === message.roomId) job.cancel();
    game.revoke(message);
    reminders?.revoke(message);
    controls.revoke(message);
    planner?.revoke(message);
  };
  handle.observe = participation?.observe;
  handle.clear = participation?.clear;
  handle.rsvp = planner?.rsvp;
  handle.remove = message => {
    if (stopped) return;
    reminders?.remove(message);
    participation?.remove(message);
    planner?.remove(message);
    controls.remove(message);
    for (const current of active.values()) {
      if (current.questionId === message.id || current.historyIds?.includes(message.id)) current.cancel();
      if (current.answerId === message.id) {
        current.deleted = true;
        current.cancel();
      }
    }
    try { memory.remove(message); }
    catch (error) { reportError('Memory deletion failed', error); }
  };
  handle.edited = message => {
    for (const current of active.values()) {
      if (current.answerId === message.id) return;
    }
    handle.remove(message);
  };
  handle.stop = () => {
    stopped = true;
    reminders?.close();
    game.stop();
    participation?.stop();
    planner?.stop();
    for (const job of active.values()) job.cancel();
  };
  return handle;
}

module.exports = { createKirara };
