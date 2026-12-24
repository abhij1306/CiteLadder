/**
 * CiteLadder's identity in PDF documents: the light design tokens read from
 * the app's token owner, its own faces (Inter for headings and text, a
 * monospace figure face for digits, all capped at weight 500) with Noto Sans
 * behind them for scripts Inter lacks, and the logo drawn from the same
 * outline data as the app's `LogoMark`.
 * Documents do not follow the web's faces (apps/app/index.html), which are
 * used only when a reader has them installed: every face here is an
 * OFL-licensed npm package with static weights, which permits embedding the
 * subsets a document uses.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import {
  LOGO_BARS,
  LOGO_BUBBLE,
  LOGO_GLYPH_BASELINE,
  LOGO_GLYPH_SCALE,
  LOGO_GLYPH_STROKE,
  LOGO_GLYPHS,
} from '@citeladder/contracts/brand-logo';
import { create as parseFont, type Font } from 'fontkit';

import { remembered } from '../lists.ts';
import { oklchToHex } from './oklch.ts';

const TOKENS = {
  ink: '--text-color-ink',
  ink2: '--text-color-ink-2',
  accent: '--color-accent',
  accentText: '--text-color-accent-text',
  well: '--color-well',
  rule: '--color-rule',
  negative: '--color-negative',
  negativeWash: '--color-negative-wash',
  warning: '--color-warning',
  warningWash: '--color-warning-wash',
} as const;
export type Tone = keyof typeof TOKENS;
export type Palette = Readonly<Record<Tone, string>>;

export type Style = 'text' | 'medium' | 'display' | 'figure' | 'figureMedium';
type Family = 'display' | 'text' | 'figure' | 'fallback';
type Weight = 400 | 500;
const STYLES: Record<Style, { families: readonly Family[]; weight: Weight }> = {
  display: { families: ['display', 'text', 'fallback'], weight: 500 },
  medium: { families: ['text', 'fallback'], weight: 500 },
  text: { families: ['text', 'fallback'], weight: 400 },
  figure: { families: ['figure', 'text', 'fallback'], weight: 400 },
  figureMedium: { families: ['figure', 'text', 'fallback'], weight: 500 },
};

/**
 * What the figure face sets: digits and the marks inside a number
 * (`. , : % + - −`), the same range as the web face's `unicode-range`
 * (apps/app/index.html). Letters and spaces fall through to Inter.
 */
const FIGURE_CHARACTERS: ReadonlySet<number> = new Set(
  [...'0123456789.,:%+-−'].map((character) => character.codePointAt(0) ?? 0),
);

const require = createRequire(import.meta.url);
const fontDirectory = (packageJson: string) => join(dirname(packageJson), 'files');
type Source = {
  family: Family;
  directory: string;
  prefix: string;
  weights: Weight[];
  only?: ReadonlySet<number>;
};
const SOURCES: readonly Source[] = [
  {
    family: 'display',
    directory: fontDirectory(require.resolve('@fontsource/inter/package.json')),
    prefix: 'inter',
    weights: [500],
  },
  {
    family: 'text',
    directory: fontDirectory(require.resolve('@fontsource/inter/package.json')),
    prefix: 'inter',
    weights: [400, 500],
  },
  {
    family: 'figure',
    directory: fontDirectory(require.resolve('@fontsource/jetbrains-mono/package.json')),
    prefix: 'jetbrains-mono',
    weights: [400, 500],
    only: FIGURE_CHARACTERS,
  },
  {
    family: 'fallback',
    directory: fontDirectory(require.resolve('@fontsource/noto-sans/package.json')),
    prefix: 'noto-sans',
    weights: [400, 500],
  },
];

type FontFile = { family: Family; weight: Weight; parsed: Font; characters: ReadonlySet<number> };
type Face = { name: string; characters: ReadonlySet<number> };
export type FaceChain = readonly [Face, ...Face[]];

let fontFiles: Promise<FontFile[]> | undefined;
let tokens: Promise<Palette> | undefined;

async function sourceFiles(source: Source): Promise<FontFile[]> {
  const subset = source.only ? 'latin' : '[a-z-]+';
  const pattern = new RegExp(String.raw`^${source.prefix}-${subset}-(400|500)-normal\.woff$`, 'u');
  const names = (await readdir(source.directory))
    .filter((name) => pattern.test(name) && source.weights.some((w) => name.includes(`-${w}-`)))
    .sort(
      (a, b) =>
        Number(!a.includes('-latin-')) - Number(!b.includes('-latin-')) || a.localeCompare(b),
    );
  return Promise.all(
    names.map(async (name) => {
      const bytes = await readFile(join(source.directory, name));
      const parsed = parseFont(bytes);
      if (!('characterSet' in parsed)) throw new Error('Expected a local single-face font');
      return {
        family: source.family,
        weight: name.includes('-500-') ? 500 : 400,
        parsed,
        characters: new Set(
          source.only
            ? parsed.characterSet.filter((code) => source.only?.has(code))
            : parsed.characterSet,
        ),
      };
    }),
  );
}

function cached<T>(current: Promise<T> | undefined, load: () => Promise<T>, reset: () => void) {
  const value = current ?? load();
  value.catch(reset);
  return value;
}

function localFonts(): Promise<FontFile[]> {
  fontFiles = cached(
    fontFiles,
    () => Promise.all(SOURCES.map(sourceFiles)).then((sets) => sets.flat()),
    () => {
      fontFiles = undefined;
    },
  );
  return fontFiles;
}

async function tokenSource(): Promise<string> {
  try {
    return await readFile(new URL('../../assets/design-tokens.css', import.meta.url), 'utf8');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    return appStylesheet();
  }
}

async function appStylesheet(): Promise<string> {
  const entry = new URL('../../../../apps/app/src/globals.css', import.meta.url);
  const parts = [...(await readFile(entry, 'utf8')).matchAll(/^@import '(\.\/[\w-]+\.css)';$/gmu)];
  const sheets = await Promise.all(
    parts.map(([, part = '']) => readFile(new URL(part, entry), 'utf8')),
  );
  return sheets.join('\n');
}

function parsePalette(css: string): Palette {
  const declared = new Map<string, string>();
  for (const match of css.matchAll(/^[ \t]*(--[\w-]+)[ \t]*:([^;{}]+);/gimu)) {
    const [, name = '', value = ''] = match;
    if (!declared.has(name)) declared.set(name, value.trim());
  }
  const resolve = (name: string, seen: ReadonlySet<string>): string => {
    const value = declared.get(name);
    const reference = /^var\((--[\w-]+)\)$/iu.exec(value ?? '')?.[1];
    if (reference && !seen.has(reference)) return resolve(reference, new Set([...seen, name]));
    const hex = value && (/^#[0-9a-f]{6}$/iu.test(value) ? value : oklchToHex(value));
    if (!hex) throw new Error(`Design token ${name} has no light sRGB colour`);
    return hex;
  };
  const token = (tone: Tone) => resolve(TOKENS[tone], new Set());
  return {
    ink: token('ink'),
    ink2: token('ink2'),
    accent: token('accent'),
    accentText: token('accentText'),
    well: token('well'),
    rule: token('rule'),
    negative: token('negative'),
    negativeWash: token('negativeWash'),
    warning: token('warning'),
    warningWash: token('warningWash'),
  };
}

export function brandPalette(): Promise<Palette> {
  tokens = cached(
    tokens,
    async () => parsePalette(await tokenSource()),
    () => {
      tokens = undefined;
    },
  );
  return tokens;
}

const LAYOUTS_KEPT = 64;

function rememberedLayouts(font: Font): Font {
  const shaped = remembered(LAYOUTS_KEPT, (text) => font.layout(text, TEXT_FEATURES));
  const layout = (text: string, features?: string[] | Record<string, boolean>) => {
    if (features !== TEXT_FEATURES) return font.layout(text, features);
    const run = shaped(text);
    const positions = run.positions.map((position) => ({ ...position }));
    return Object.assign(Object.create(run), { positions });
  };
  return Object.assign(Object.create(font), { layout });
}

export async function registerFaces(
  document: PDFKit.PDFDocument,
): Promise<Record<Style, FaceChain>> {
  const files = (await localFonts()).map((file, index) => {
    const name = `face-${index}`;
    Reflect.apply(document.registerFont, document, [name, rememberedLayouts(file.parsed)]);
    return { ...file, name };
  });
  const chain = (style: Style): FaceChain => {
    const [first, ...rest] = STYLES[style].families.flatMap((family) =>
      files.filter((file) => file.family === family && file.weight === STYLES[style].weight),
    );
    if (!first) throw new Error(`No local font for the ${style} style`);
    return [first, ...rest];
  };
  return {
    display: chain('display'),
    medium: chain('medium'),
    text: chain('text'),
    figure: chain('figure'),
    figureMedium: chain('figureMedium'),
  };
}

export const TEXT_FEATURES = {
  liga: false,
  clig: false,
  tnum: true,
} as unknown as PDFKit.Mixins.OpenTypeFeatures[];

export function drawLogo(
  document: PDFKit.PDFDocument,
  palette: Palette,
  { x, y, height }: Readonly<{ x: number; y: number; height: number }>,
) {
  document
    .save()
    .translate(x, y)
    .scale(height / 100);
  document.path(LOGO_BUBBLE).fill(palette.ink);
  for (const bar of LOGO_BARS)
    document.roundedRect(bar.x, bar.y, bar.width, bar.height, 1.1).fill(palette.accent);
  for (const glyph of LOGO_GLYPHS) {
    const color = glyph.tone === 'accent' ? palette.accent : palette.ink;
    document
      .save()
      .translate(glyph.x, LOGO_GLYPH_BASELINE)
      .scale(LOGO_GLYPH_SCALE, -LOGO_GLYPH_SCALE)
      .lineWidth(LOGO_GLYPH_STROKE)
      .lineJoin('round')
      .lineCap('round')
      .path(glyph.d)
      .fillAndStroke(color, color)
      .restore();
  }
  document.restore();
}
