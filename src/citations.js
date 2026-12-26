'use strict';

// Use the hostname from the actual target. A search result's title can contain
// Discord markup, mentions or a misleading domain.
function sourceLink(raw) {
  if (typeof raw !== 'string') return '';
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  const href = url.href.replaceAll('(', '%28').replaceAll(')', '%29');
  return '[' + url.hostname.replace(/^www\./, '') + '](<' + href + '>)';
}

function citedText({ text, annotations = [] }) {
  const citations = annotations.filter(a => a.type === 'url_citation')
    .sort((a, b) => a.start_index - b.start_index);
  if (!citations.length) return text;

  // Each annotation is relative to its own untrimmed output part. Some SDK
  // callers use UTF-16 offsets, while code point offsets count emoji once.
  const chars = Array.from(text);
  let output = '';
  let cursor = 0;
  for (const { start_index: start, end_index: end, url } of citations) {
    const link = sourceLink(url);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      if (link && !text.includes(url)) output += ' ' + link;
      continue;
    }
    let from = start;
    let to = end;
    const span = chars.slice(start, end).join('');
    const utf16 = text.slice(start, end);
    const wholeMarker = value => /^\(?\[[^\]]+\]\(.+\)\)?$/.test(value) && value.split('(').length === value.split(')').length;
    if (chars.length !== text.length && utf16.includes(url) &&
        (!span.includes(url) || (wholeMarker(utf16) && !wholeMarker(span)))) {
      from = Array.from(text.slice(0, start)).length;
      to = Array.from(text.slice(0, end)).length;
    }
    if (from < cursor || to > chars.length) {
      if (link && !output.includes(link) && !text.slice(cursor).includes(url)) output += ' ' + link;
      continue;
    }
    output += chars.slice(cursor, from).join('');
    const original = chars.slice(from, to).join('');
    // Replace citation markers, never delete a factual claim covered by a span.
    if (original.includes(url) || /^\s*(?:\[\d+\]|【[^】]+】|\uE200[^\uE201]*\uE201)\s*$/u.test(original)) {
      if (link) output += link;
    } else {
      output += original + (link ? ' ' + link : '');
    }
    cursor = to;
  }
  return output + chars.slice(cursor).join('');
}

function responseText(response) {
  const parts = response.output.filter(item => item.type === 'message' && item.phase !== 'commentary')
    .flatMap(item => item.content);
  return parts.filter(part => part.type === 'output_text').map(citedText).join('\n').trim()
    || parts.find(part => part.type === 'refusal')?.refusal;
}

module.exports = { responseText };
