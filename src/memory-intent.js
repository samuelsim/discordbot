'use strict';

// Classify complete requests only. Confirmation is meaningful only in a
// pending flow owned by this speaker in this channel.
function parseMemoryIntent(text) {
  const line = text.trim().replace(/[?!.]+$/, '').replace(/\s+/g, ' ');
  if (!line || /["“”`]|(?:^|\s)['‘]|\b(?:if|unless|hypothetically|suppose)\b/i.test(line)) return null;
  const request = line
    .replace(/^(?:hey[, ]+)?kirara[, ]+/i, '')
    .replace(/^(?:please|kindly)[, ]+/i, '')
    .replace(/ (?:in this channel|in this thread|in this chat)$/i, '')
    .replace(/^(?:(?:can|could|would|will) you|i(?:'d|’d| would) like you to) /i, '')
    .replace(/^(?:please|kindly)[, ]+/i, '')
    .replace(/[, ]+(?:please|thanks|thank you)$/i, '').trim();

  if (/^(?:yes(?:,? (?:do it|go ahead|(?:delete|forget) (?:it|them)))?|confirm|i confirm|go ahead|do it)$/i.test(request)
      || /^please do$/i.test(line)) {
    return { action: 'confirm' };
  }
  if (/^(?:no(?:,? keep (?:it|them))?|nope|cancel(?: it)?|never ?mind|stop|keep (?:it|them))$/i.test(request)) {
    return { action: 'cancel' };
  }

  const duration = request.replace(/^how long (?:do|can|will) you (?:remember|retain|keep|store)\b/i, '');
  if ((duration !== request && /^(?: (?:our |my |these )?(?:messages|memories|conversations|chats|things|me|data|information))?$/i.test(duration))
      || /^how long does your memory last$/i.test(request)
      || /^(?:how does your memory work|what(?: is|['’]s) your (?:memory|data) retention(?: policy| period)?)$/i.test(request)) {
    return { action: 'policy' };
  }

  const recall = request.match(/^(?:what (?:do|can) you (?:remember|recall)|tell me what you remember|(?:show|list)(?: me)? my (?:saved )?memories)(?: about (.+))?$/i);
  if (recall) {
    const topic = recall[1];
    return !topic || /^me$/i.test(topic) ? { action: 'recall' } : { action: 'recall', topic };
  }

  const deletion = request.match(/^(forget|delete|erase|clear|remove|wipe)(?: (.+))?$/i);
  if (!deletion) return null;
  const target = deletion[2] || '';
  if (/^(?:(?:about )?it|to\b.*|not\b.*|me not|about it all|the past)$/i.test(target) ||
      /\b(?:for now|for a moment|for a minute|instead)\b/i.test(target)) return null;
  // Non-memory uses of delete/remove (e.g. editing a picture) are ordinary chat.
  if (!/^forget$/i.test(deletion[1]) && !/\b(?:memor(?:y|ies)|history|exchanges?|what i)\b/i.test(target)) return null;
  const subject = target.replace(/ from (?:your )?memory$/i, '').replace(/^about /i, '');
  if (/^(?:me|everything (?:you (?:know|remember) )?about me)$/i.test(subject)
      || /^everything i(?:['’]ve| have)? told you(?: here)?$/i.test(subject)
      || /^(?:all (?:of )?)?my (?:saved )?(?:exchanges|memories|(?:chat |conversation )?history)$/i.test(subject)
      || /^(?:all )?(?:your )?memories (?:of|about) me$/i.test(subject)) {
    return { action: 'all' };
  }
  if (/^(?:what i (?:just )?(?:said|told you|asked)|(?:my|our|the) (?:last|previous) (?:message|question|exchange|request))$/i.test(subject)) {
    return { action: 'last' };
  }
  if (/^(?:this|that)(?: message| exchange)?$/i.test(subject)) return { action: 'reference' };
  const topic = subject.replace(/^(?:(?:the fact )?that |what i (?:said|told you) about |my (?:saved )?memor(?:y|ies) (?:of|about) )/i, '');
  if (!topic || /[@;?!]|\b(?:and|or) (?:forget|delete|erase|remove)\b/i.test(topic)
      || /^(?:everything|all|someone|somebody|this|that|him|her|his|them|their|our|your|it|us|memory|memories)\b/i.test(topic)
      || (!/^my /i.test(topic) && /['’]s\b/i.test(topic))) return { action: 'clarify' };
  return { action: 'topic', topic };
}

module.exports = { parseMemoryIntent };
