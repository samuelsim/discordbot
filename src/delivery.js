'use strict';

function splitReply(text) {
  const parts = [];
  while (text.length > 2000) {
    let end = text.lastIndexOf('\n', 1999) + 1;
    if (end < 1000) end = text.lastIndexOf(' ', 1999) + 1;
    if (end < 1000) end = /[\uD800-\uDBFF]/.test(text[1999]) ? 1999 : 2000;
    // Keep clickable source links intact across the 2,000-character boundary.
    for (const link of text.matchAll(/\[[^\]\n]{1,256}\]\(<?https?:\/\/[^\s)]+\)/g)) {
      if (link.index >= end) break;
      if (link.index + link[0].length > end) end = link.index;
    }
    if (!end) return []; // An oversized link needs the Markdown attachment.
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  if (text) parts.push(text);
  return parts;
}

async function deliver(pending, { text = '', images = [] }) {
  const files = images.map((attachment, i) => ({ attachment, name: 'kirara-' + (i + 1) + '.png' }));
  const parts = text.length <= 8000 ? splitReply(text) : [];
  if (text && (!parts.length || parts.length > 4)) {
    files.push({ attachment: Buffer.from(text), name: 'kirara.md' });
    parts.length = 0;
  }
  const [first, ...rest] = parts;
  const payload = { content: first || null };
  if (files.length) payload.files = files;
  await pending.edit(payload);
  return rest;
}

module.exports = { splitReply, deliver };
