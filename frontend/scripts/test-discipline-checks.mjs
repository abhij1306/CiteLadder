import path from 'node:path';

import { lineIndex, parseSource, walk } from './source-ast.mjs';

const WEAK_MATCHERS = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy']);
const TEST_CALLS = new Set(['it', 'test', 'describe']);
const HOOKS = new Set(['beforeAll', 'beforeEach', 'afterAll', 'afterEach']);
const SKIPPERS = new Set(['skip', 'todo']);
const TEST_TIMEOUT_KEYS = new Set(['testTimeout', 'hookTimeout']);
const MOCKERS = new Set(['mock', 'doMock']);
const APP_EDGE_MODULES = new Set([
  '@/lib/navigation/hard-navigate',
  '@/lib/download',
  '@/lib/csv/download',
]);
const ISSUE_LINK = /github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/u;

const propertyName = (node) =>
  node?.type === 'MemberExpression' && !node.computed ? node.property?.name : undefined;
const identifierName = (node) => (node?.type === 'Identifier' ? node.name : undefined);
const calleeOf = (node) => (node?.type === 'CallExpression' ? node.callee : undefined);
const isCallTo = (node, object, property) => {
  const callee = calleeOf(node);
  return identifierName(callee?.object) === object && propertyName(callee) === property;
};
const keyName = (property) =>
  property?.type === 'Property' ? (property.key?.name ?? property.key?.value) : undefined;
const hasKey = (node, names) =>
  node?.type === 'ObjectExpression' &&
  node.properties.some((property) => names.has(keyName(property)));
const isNumber = (node) => node?.type === 'Literal' && typeof node.value === 'number';
const isFunction = (node) =>
  node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
const isTimeoutArgument = (node) =>
  node !== undefined && !isFunction(node) && node.type !== 'ObjectExpression';
const stringValue = (node) => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral')
    return node.quasis.map((quasi) => quasi.value.cooked).join('');
  return undefined;
};

function contains(node, predicate) {
  let found = false;
  walk(node, (inner) => {
    if (!found && predicate(inner)) found = true;
  });
  return found;
}

function countWhere(source, label, predicate) {
  let count = 0;
  walk(parseSource(source, label), (node) => {
    if (predicate(node)) count += 1;
  });
  return count;
}

function weakAssertion(node) {
  const callee = calleeOf(node);
  const matcher = propertyName(callee);
  if (WEAK_MATCHERS.has(matcher)) return true;
  return matcher === 'toThrow' && propertyName(callee.object) === 'not';
}

const callsSetTimeout = (node) => {
  const callee = calleeOf(node);
  return identifierName(callee) === 'setTimeout' || propertyName(callee) === 'setTimeout';
};

function sleep(node) {
  if (propertyName(calleeOf(node)) === 'waitForTimeout') return true;
  return (
    node.type === 'NewExpression' &&
    identifierName(node.callee) === 'Promise' &&
    contains(node.arguments, callsSetTimeout)
  );
}

function testCallName(callee) {
  if (callee?.type === 'CallExpression') return testCallName(callee.callee);
  const direct = identifierName(callee);
  if (direct) return direct;
  return identifierName(callee?.object) ?? identifierName(callee?.object?.object);
}

function perTestTimeout(node) {
  if (node.type !== 'CallExpression') return false;
  if (isCallTo(node, 'vi', 'setConfig')) return hasKey(node.arguments[0], TEST_TIMEOUT_KEYS);
  if (isCallTo(node, 'test', 'setTimeout')) return true;
  const name = testCallName(node.callee);
  const [, second, third] = node.arguments;
  if (HOOKS.has(identifierName(node.callee))) return second !== undefined;
  if (!TEST_CALLS.has(name)) return false;
  return (
    isNumber(second) ||
    isTimeoutArgument(third) ||
    [second, third].some((argument) => hasKey(argument, new Set(['timeout'])))
  );
}

function internalMock(node, label) {
  if (node.type !== 'CallExpression' || identifierName(node.callee?.object) !== 'vi') return false;
  if (!MOCKERS.has(propertyName(node.callee))) return false;
  const target = stringValue(node.arguments[0]) ?? '';
  const owned = target.startsWith('.')
    ? `@/${path.posix.join(path.posix.dirname(label), target)}`
    : target;
  return /^@\/(?:lib|components)\//u.test(owned) && !APP_EDGE_MODULES.has(owned);
}

export const TEST_RATCHETS = [
  {
    section: 'weak-assertion',
    noun: 'weak assertions (toBeDefined, toBeTruthy, toBeFalsy, not.toThrow)',
    fix: 'assert a literal expected value or an observable effect',
    count: (source, label) => countWhere(source, label, weakAssertion),
  },
  {
    section: 'sleep',
    noun: 'sleeps',
    fix: 'await the event or state instead of a timer',
    count: (source, label) => countWhere(source, label, sleep),
  },
  {
    section: 'per-test-timeout',
    noun: 'per-test timeouts',
    fix: 'make the test fast instead of raising its limit',
    count: (source, label) => countWhere(source, label, perTestTimeout),
  },
  {
    section: 'internal-mock',
    noun: 'vi.mock calls on our own modules',
    fix: 'render through renderWithProviders and serve API reads with MSW; mock only what leaves the app',
    count: (source, label) => countWhere(source, label, (node) => internalMock(node, label)),
  },
].map((ratchet) => ({
  ...ratchet,
  file: 'test-discipline-baseline.json',
  flag: '--write-test-discipline-baseline',
}));

function modifierChain(callee) {
  const modifiers = [];
  let node = callee;
  while (node?.type === 'MemberExpression') {
    modifiers.push(propertyName(node));
    node = node.object;
  }
  return { root: identifierName(node), modifiers };
}

const skipOption = (node) =>
  node?.type === 'ObjectExpression' &&
  node.properties.some(
    (property) =>
      SKIPPERS.has(keyName(property)) &&
      !(property.value?.type === 'Literal' && property.value.value === false),
  );

function unlinkedSkip(node) {
  const callee = calleeOf(node);
  const { root, modifiers } = modifierChain(callee);
  const skipped =
    (TEST_CALLS.has(root) && modifiers.some((modifier) => SKIPPERS.has(modifier))) ||
    (TEST_CALLS.has(identifierName(callee)) && skipOption(node.arguments[1])) ||
    ['xit', 'xtest', 'xdescribe'].includes(identifierName(callee));
  return skipped && !ISSUE_LINK.test(stringValue(node.arguments[0]) ?? '');
}

export function testDisciplineFindings(source, label) {
  const lineOf = lineIndex(source);
  const findings = [];
  walk(parseSource(source, label), (node) => {
    if (unlinkedSkip(node))
      findings.push({
        file: label,
        line: lineOf(node.start),
        message: 'skipped or todo test without its reason and a GitHub issue link in the title',
      });
  });
  return findings;
}

const readsClock = (node) =>
  (node.type === 'NewExpression' &&
    identifierName(node.callee) === 'Date' &&
    node.arguments.length === 0) ||
  isCallTo(node, 'Date', 'now');

export function queryKeyClockFindings(source, label) {
  const lineOf = lineIndex(source);
  const findings = [];
  walk(parseSource(source, label), (node) => {
    if (keyName(node) === 'queryKey' && contains(node.value, readsClock))
      findings.push({
        file: label,
        line: lineOf(node.start),
        message:
          'query key reads the clock; key on the stable range and resolve "now" in the query function',
      });
  });
  return findings;
}
