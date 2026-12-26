'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMemoryIntent } = require('../src/memory-intent');

function check(expected, ...phrases) {
  for (const phrase of phrases) assert.deepEqual(parseMemoryIntent(phrase), expected, phrase);
}

test('recognizes policy questions and personal recall', () => {
  check({ action: 'policy' }, 'How long does your memory last?', 'How long do you keep our chats?');
  check({ action: 'recall' }, 'What do you remember about me?', 'Could you please show me my memories?');
  check({ action: 'recall', topic: 'my dog' }, 'What do you remember about my dog?');
});

test('separates all, last and referenced exchanges', () => {
  check({ action: 'all' }, 'Forget everything about me', 'Forget me!', 'Please delete all my memories.',
    'forget everything I told you', 'Forget everything I’ve told you here', 'forget all my saved exchanges');
  check({ action: 'last' }, 'Forget what I just said', 'Could you forget our last exchange, please?');
  check({ action: 'reference' }, 'forget that', 'Forget this message');
});

test('keeps the original topic and strips polite wrappers', () => {
  check({ action: 'topic', topic: 'my dog’s name' }, 'Forget my dog’s name');
  check({ action: 'topic', topic: 'I live in Singapore' }, 'Please forget that I live in Singapore.');
  check({ action: 'topic', topic: 'pizza' }, 'Forget about pizza');
  check({ action: 'topic', topic: 'the trip to Kyoto' }, 'Forget the trip to Kyoto.');
  check({ action: 'topic', topic: 'my trip' }, 'forget what I told you about my trip');
  check({ action: 'topic', topic: 'my favorite color' }, 'Can you please forget my favorite color?');
});

test('asks for clarification when ownership or scope is unclear', () => {
  check({ action: 'clarify' }, 'Forget', 'Please forget everything', 'erase your memory',
    'Delete Alice’s memories', 'Forget @Alex', 'forget his history', 'delete someone else’s memories');
});

test('recognizes exact confirmation and cancellation replies', () => {
  check({ action: 'confirm' }, 'yes, forget it', 'Yes!', 'I confirm.', 'Please do.');
  check({ action: 'cancel' }, 'no, keep it', 'No', 'Cancel', 'Never mind');
  check(null, 'yes, I like pizza', 'no, I have a question');
});

test('ignores idioms, quotes, hypotheticals, negations and unrelated requests', () => {
  check(null, 'Forget about it', 'Forget it!', 'don’t forget to feed my cat', 'Please do not forget me',
    'forget to call home', 'forget my name for now', 'What if I say forget me?', '“Forget me”',
    'Please forget "my dog"', 'Forget everything about me if I leave', 'remove my dog from the image',
    'How long do you remember the Roman Empire lasting?', '$forget$', '$memory$', 'What is a forget-me-not?');
});
