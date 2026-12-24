const REFUSED_WORDS = [
  'apple-pay',
  'paypal',
  'checkout',
  'billing',
  'payment',
  'currency',
  'purchase',
  'subscription',
  'password',
  'secret',
  'autofill',
  '::placeholder',
  '<form',
  '<input',
  '<textarea',
  '<select',
  '<iframe',
  'new function(',
  'innerhtml',
  'document.write',
  'xmlhttprequest',
  'websocket',
  'eventsource',
  'sendbeacon',
  'localstorage',
  'sessionstorage',
  'indexeddb',
  'document.cookie',
];
const REFUSED_PATTERNS = [
  /credit.?card|card.?number/u,
  /\b(?:cvc|cvv|iban|stripe)\b/u,
  /\b(?:eval|import|fetch)\(/u,
];
const CLASS_TOKEN = /^[a-z][a-z0-9:./-]*$/u;
const CLASS_ATTRIBUTE = /\bclass:\s*(?:"([^"\\\n]*)"|`([^`\\]*)`)/gu;
const QUOTED = /"([^"\\\n]*)"|`([^`\\]*)`/gu;

function tokens(match: RegExpMatchArray) {
  return (match[1] ?? match[2] ?? '')
    .replaceAll(/\$\{[^}]*\}/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean);
}

function refuses(line: string) {
  const text = line.toLowerCase();
  return (
    REFUSED_WORDS.some((word) => text.includes(word)) ||
    REFUSED_PATTERNS.some((pattern) => pattern.test(text))
  );
}

export function refusedText(html: string) {
  return html
    .split('\n')
    .flatMap((line, index) => (refuses(line) ? [`${index + 1}: ${line.trim().slice(0, 80)}`] : []));
}

export function unstyledClasses({ code, styles }: Readonly<{ code: string; styles: string }>) {
  const styled = new Set(
    [...styles.matchAll(/\.((?:\\.|[\w-])+)/gu)].map((match) => match[1]?.replaceAll('\\', '')),
  );
  const named = [...code.matchAll(CLASS_ATTRIBUTE)].flatMap(tokens);
  const listed = [...code.matchAll(QUOTED)]
    .map(tokens)
    .filter(
      (list) =>
        list.every((token) => CLASS_TOKEN.test(token)) && list.some((token) => styled.has(token)),
    )
    .flat();
  return [...new Set([...named, ...listed])].filter((token) => !styled.has(token));
}
