const FACE = String.raw`\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?`;
const EMOJI = String.raw`${FACE}(?:\u200D${FACE})*|[#*\d]\uFE0F\u20E3`;
const REGION_FLAG = String.raw`\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}`;
const JOINING_SCRIPTS = [
  'Arabic',
  'Syriac',
  'Mongolian',
  'Devanagari',
  'Bengali',
  'Gurmukhi',
  'Gujarati',
  'Oriya',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Sinhala',
  'Khmer',
  'Myanmar',
];
const SCRIPT = JOINING_SCRIPTS.map((name) => String.raw`\p{Script_Extensions=${name}}`).join('');
const LETTER = String.raw`(?=[${SCRIPT}])[\p{L}\p{M}]`;
const JOINED = String.raw`${LETTER}[\u200C\u200D](?=${LETTER})`;
const HIDDEN = String.raw`(?![\n\t])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\u2800]`;
const KEPT_OR_HIDDEN = new RegExp(`(${REGION_FLAG}|${EMOJI}|${JOINED})|${HIDDEN}`, 'gu');

const code = (character: string) =>
  `[U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`;

export const markHidden = (text: string) =>
  text
    .replaceAll('\r\n', '\n')
    .replace(KEPT_OR_HIDDEN, (match, kept?: string) => kept ?? code(match));

export const hasHidden = (text: string) => markHidden(text) !== text.replaceAll('\r\n', '\n');
