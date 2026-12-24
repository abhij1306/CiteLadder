import { expect, it } from 'vite-plus/test';

import { hasHidden, markHidden } from './hidden-characters';

it.each([
  ['a direction override', 'safe\u202Egpj.exe', 'safe[U+202E]gpj.exe'],
  ['a zero-width space', 'pay\u200Bpal', 'pay[U+200B]pal'],
  ['a joiner between letters', 'a\u200Db', 'a[U+200D]b'],
  ['a non-joiner between Latin letters', 'pay\u200Cpal', 'pay[U+200C]pal'],
  ['a joiner at the start of a value', '\u200Dشود', '[U+200D]شود'],
  ['a non-joiner at the end of a value', 'می\u200C', 'می[U+200C]'],
  ['a non-joiner before a space', 'می\u200C شود', 'می[U+200C] شود'],
  ['repeated non-joiners', 'می\u200C\u200Cشود', 'می[U+200C][U+200C]شود'],
  ['a joiner after an emoji', '👍\u200D', '👍[U+200D]'],
  ['a direction mark in Persian', 'می\u200Fشود', 'می[U+200F]شود'],
  ['a tag character', 'ok\u{E0041}', 'ok[U+E0041]'],
  ['a filler letter', 'ok\u3164', 'ok[U+3164]'],
  ['a control character', 'ok\u0007', 'ok[U+0007]'],
  ['a line separator', 'one\u2028two', 'one[U+2028]two'],
])('marks %s', (_, text, marked) => {
  expect(markHidden(text)).toBe(marked);
  expect(hasHidden(text)).toBe(true);
});

it.each([
  ['line breaks, tabs and accents', 'Crème\n\tbrûlée'],
  ['other scripts', 'בדיקה 測試'],
  ['a Persian non-joiner', 'می\u200Cشود و کتاب\u200Cها'],
  ['a Hindi joiner', 'क्\u200Dष'],
  ['a Bengali joiner', 'র\u200D্যাব'],
  ['a Sinhala joiner', 'ශ්\u200Dරී'],
  ['a Kannada non-joiner', 'ರಾಜ್\u200Cಕುಮಾರ್'],
  ['emoji sequences', '👩🏽\u200D💻 👨\u200D👩\u200D👧 🏳\uFE0F\u200D🌈 ❤\uFE0F 1\uFE0F\u20E3'],
  ['a region flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'],
])('leaves %s as written', (_, text) => {
  expect(markHidden(text)).toBe(text);
  expect(hasHidden(text)).toBe(false);
});

it('reads a Windows line break as a plain one', () => {
  expect(markHidden('one\r\ntwo')).toBe('one\ntwo');
  expect(hasHidden('one\r\ntwo')).toBe(false);
});
