import fs from 'node:fs';
import path from 'node:path';

import {
  RATCHETS,
  baselineDiffFailures,
  baselineRatchetFailures,
  loweredBaseline,
  typeDisciplineFindings,
} from './type-discipline-checks.mjs';
import {
  TEST_RATCHETS,
  queryKeyClockFindings,
  testDisciplineFindings,
} from './test-discipline-checks.mjs';

const root = process.cwd();
const failures = [];
const ignored = new Set(
  execFileSync(
    '/usr/bin/git',
    ['-C', root, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    {
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter(Boolean),
);
const isIgnored = (relative) =>
  [...ignored].some(
    (entry) => relative === entry || relative.startsWith(entry.endsWith('/') ? entry : `${entry}/`),
  );

for (const owner of [
  'ai-traffic.ts',
  'auth.ts',
  'integrations.ts',
  'opportunities.ts',
  'performance.ts',
  'projects.ts',
  'prompts.ts',
  'providers.ts',
  'runs.ts',
  'visibility.ts',
]) {
  if (!fs.existsSync(path.join(root, 'lib', 'api', owner))) {
    failures.push(`lib/api/${owner} is missing.`);
  }
}

const NAVIGATION_OWNERS = new Set(['lib/navigation/hard-navigate.ts']);
const HARD_NAVIGATION = [
  /location\s*\.\s*(?:assign|replace)\s*\(/,
  /location\s*\.\s*href\s*=[^=]/,
  /history\s*\.\s*(?:push|replace)State\s*\(/,
];
const BLOCK_COMMENT = /\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//g;

function sourceFiles(directory) {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return [];
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', 'build'].includes(entry.name)) return [];
    const relative = `${directory}/${entry.name}`;
    if (isIgnored(entry.isDirectory() ? `${relative}/` : relative)) return [];
    if (entry.isDirectory()) return sourceFiles(relative);
    return /\.(?:ts|tsx)$/.test(entry.name) ? [relative] : [];
  });
}

for (const file of ['apps/app/src', 'components', 'lib'].flatMap(sourceFiles)) {
  if (NAVIGATION_OWNERS.has(file) || /\.test(?:-support)?\./.test(file)) continue;
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const code = source.replace(BLOCK_COMMENT, '').replace(/\/\/.*/g, '');
  if (HARD_NAVIGATION.some((pattern) => pattern.test(code))) {
    failures.push(`${file} navigates the browser directly; use lib/navigation/hard-navigate.ts.`);
  }
}

const IMPORT_SPECIFIER =
  /(?:^|[;\n}])\s?(?:import|export)\s(type\s)?(?:([^;]*?)\sfrom\s)?['"]([^'"]+)['"]/g;
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

const CONTRACTS = '@citeladder/contracts';

function importBase(from, specifier) {
  if (specifier.startsWith('@/')) return specifier.slice(2);
  if (specifier === CONTRACTS) return 'packages/contracts/src/index';
  if (specifier.startsWith(`${CONTRACTS}/`))
    return `packages/contracts/src/${specifier.slice(CONTRACTS.length + 1)}`;
  if (specifier.startsWith('.')) return path.join(path.dirname(from), specifier);
  return null;
}

function resolveImport(from, specifier) {
  const base = importBase(from, specifier);
  const file =
    base === null
      ? undefined
      : RESOLVE_SUFFIXES.map((suffix) => base + suffix).find((candidate) =>
          fs.statSync(path.join(root, candidate), { throwIfNoEntry: false })?.isFile(),
        );
  return file ? { kind: 'file', name: file } : { kind: 'package', name: specifier };
}

function typeOnlyClause(clause) {
  const named = clause.trim();
  return (
    /^\{[^}]*\}$/.test(named) &&
    named
      .slice(1, -1)
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .every((name) => name.startsWith('type '))
  );
}

function staticImportGraph(entry) {
  const files = new Set();
  const packages = new Set();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop();
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const code = source
      .replace(BLOCK_COMMENT, '')
      .replace(/^[ \t]*\/\/.*$/gm, '')
      .replace(/\s+/g, (space) => (space.includes('\n') ? '\n' : ' '));
    for (const [, typeOnly, clause, specifier] of code.matchAll(IMPORT_SPECIFIER)) {
      if (typeOnly || (clause && typeOnlyClause(clause))) continue;
      const target = resolveImport(file, specifier);
      if (target.kind === 'file') pending.push(target.name);
      else packages.add(target.name);
    }
  }
  return { files, packages };
}

const BOOT_ENTRY = 'apps/app/src/main.tsx';
const BOOT_EXCLUDED = [
  {
    matches: (graph) => [...graph.packages].filter((name) => name.startsWith('@amplitude/')),
    fix: 'load analytics with import() inside the effect that starts it',
  },
  {
    matches: (graph) => [...graph.files].filter((name) => name === 'lib/icons.ts'),
    fix: 'import shell icons from lib/icons-shell.ts and leave the full icon set to route chunks',
  },
];
const bootGraph = staticImportGraph(BOOT_ENTRY);
for (const { matches, fix } of BOOT_EXCLUDED) {
  for (const name of matches(bootGraph))
    failures.push(`${BOOT_ENTRY} statically imports ${name} into the boot chunk; ${fix}.`);
}

for (const file of sourceFiles('lib/api')) {
  if (file.includes('.test.')) continue;
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  if (/\bz\s*\.\s*(?:object|strictObject|looseObject)\s*\(/.test(source)) {
    failures.push(`${file} declares an API object schema outside packages/contracts.`);
  }
}

const facade = path.join(root, 'lib', 'api', 'index.ts');
if (fs.existsSync(facade)) {
  const source = fs.readFileSync(facade, 'utf8');
  if (/\bfetch\s*\(/.test(source) || /from\s+['"]\.\/client['"]/.test(source)) {
    failures.push('lib/api/index.ts must not own transport.');
  }
}

const ratchetCounts = RATCHETS.map(() => ({}));
for (const file of ['apps', 'components', 'lib', 'packages', 'services'].flatMap(sourceFiles)) {
  if (/\.(?:test|spec)\.tsx?$|\.d\.ts$|\/(?:test|e2e|generated)\//.test(file)) continue;
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  for (const { line, message } of [
    ...typeDisciplineFindings(source, file),
    ...queryKeyClockFindings(source, file),
  ])
    failures.push(`${file}:${line}: ${message}`);
  RATCHETS.forEach((ratchet, index) => {
    const count = ratchet.count(source, file);
    if (count) ratchetCounts[index][file] = count;
  });
}
RATCHETS.forEach((ratchet, index) =>
  failures.push(...ratchetFailures(ratchet, ratchetCounts[index])),
);

const testCounts = TEST_RATCHETS.map(() => ({}));
for (const file of ['apps', 'components', 'e2e', 'lib', 'packages', 'services', 'test'].flatMap(
  sourceFiles,
)) {
  if (!/\.(?:test|spec|scale)\.tsx?$/.test(file)) continue;
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  for (const { line, message } of testDisciplineFindings(source, file))
    failures.push(`${file}:${line}: ${message}`);
  TEST_RATCHETS.forEach((ratchet, index) => {
    const count = ratchet.count(source, file);
    if (count) testCounts[index][file] = count;
  });
}
TEST_RATCHETS.forEach((ratchet, index) =>
  failures.push(...ratchetFailures(ratchet, testCounts[index])),
);

function baselineAtBase(ratchet) {
  const base = process.env.COMPLEXITY_BASE_SHA;
  if (!base || /^0+$/.test(base)) return null;
  if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error(`invalid COMPLEXITY_BASE_SHA: ${base}`);
  try {
    return sectionOf(
      ratchet,
      JSON.parse(
        execFileSync(
          '/usr/bin/git',
          ['-C', root, 'show', `${base}:frontend/scripts/${ratchet.file}`],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        ),
      ),
    );
  } catch (error) {
    if (/does not exist in|exists on disk, but not in/.test(String(error?.stderr))) return null;
    throw error;
  }
}

function sectionOf(ratchet, stored) {
  return ratchet.section ? (stored[ratchet.section] ?? {}) : stored;
}

function ratchetFailures(ratchet, counts) {
  const target = path.join(root, 'scripts', ratchet.file);
  const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
  let baseline = sectionOf(ratchet, stored);
  if (process.argv.includes(ratchet.flag)) {
    baseline = loweredBaseline(counts, baseline);
    const next = ratchet.section ? { ...stored, [ratchet.section]: baseline } : baseline;
    fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`);
  }
  const base = baselineAtBase(ratchet);
  return [
    ...baselineRatchetFailures({ counts, baseline, ratchet }),
    ...(base ? baselineDiffFailures({ base, baseline, ratchet }) : []),
  ];
}

const tracked = execFileSync(
  '/usr/bin/git',
  ['-C', root, 'ls-files', '--full-name', '--', ':(top)'],
  { encoding: 'utf8' },
).split('\n');
for (const file of tracked.filter((name) => /\.(?:sh|bash)$/.test(name))) {
  failures.push(`${file}: workflow scripts are Node run through pnpm, not shell`);
}
for (const file of tracked.filter((name) =>
  ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].includes(name),
)) {
  failures.push(`${file}: the pnpm workspace root is frontend/; no root lockfile`);
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('Frontend architecture guard passed.');
