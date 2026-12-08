import type { ReactNode } from 'react';

import { BrandMark, type BrandMarkPlacement } from '@/components/ui/brand-mark';
import { Inline } from '@/components/ui/layout';
import { Text } from '@/components/ui/typography';
import { EngineGlyph, EngineShapes } from '@/components/ui/engine-glyph';
import type { EngineKey } from '@/components/ui/engine-svg';
import { useEngineCatalog } from '@/lib/providers/engines';

export type { EngineKey } from '@/components/ui/engine-svg';

export function engineMarkKey(engine: string): EngineKey | null {
  if (engine.startsWith('chatgpt')) return 'chatgpt';
  if (engine.startsWith('gemini')) return 'gemini';
  if (engine === 'claude') return 'claude';
  if (engine === 'perplexity') return 'perplexity';
  if (engine === 'grok') return 'grok';
  if (engine.startsWith('google_ai')) return 'google';
  if (engine === 'meta_ai') return 'meta_ai';
  return null;
}

export function EngineBrandMark({
  engine,
  placement = 'inline',
}: Readonly<{ engine: string; placement?: 'inline' | 'row' }>) {
  const key = engineMarkKey(engine);
  return key ? <GlyphMark glyph={key} placement={placement} /> : null;
}

export function GlyphMark({
  glyph,
  placement = 'inline',
}: Readonly<{ glyph: EngineKey; placement?: BrandMarkPlacement }>) {
  return (
    <BrandMark kind="glyph" glyph={glyph} placement={placement}>
      <EngineShapes engine={glyph} brand />
    </BrandMark>
  );
}

export function engineOptionMark(engine: string): ReactNode {
  return engineMarkKey(engine) ? <EngineBrandMark engine={engine} /> : undefined;
}

export function EngineMark({
  engine,
  placement = 'row',
  brand = false,
}: Readonly<{
  engine: EngineKey;
  placement?: 'inline' | 'row' | 'card' | 'feature';
  brand?: boolean;
}>) {
  return <EngineGlyph engine={engine} brand={brand} size={placement} flow="item" />;
}

export function EngineName({ engine }: Readonly<{ engine: string }>) {
  const catalog = useEngineCatalog();
  const provider = catalog.provider(engine);
  return (
    <>
      {catalog.label(engine)}
      {provider ? <Text variant="caption"> {provider}</Text> : null}
    </>
  );
}

export function EngineLabel({ engine }: Readonly<{ engine: string }>) {
  return (
    <Inline as="span" inline>
      <EngineBrandMark engine={engine} />
      <span>
        <EngineName engine={engine} />
      </span>
    </Inline>
  );
}

export function EngineCell({ engine }: Readonly<{ engine: string }>) {
  const label = useEngineCatalog().label(engine);
  if (!engineMarkKey(engine)) return <>{label}</>;
  return (
    <span title={label} className="inline-flex items-center">
      <EngineBrandMark engine={engine} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function EngineStack({ engines }: Readonly<{ engines: readonly string[] }>) {
  const { label } = useEngineCatalog();
  const names = engines.map(label).join(', ');
  const marks = [...new Set(engines.flatMap((engine) => engineMarkKey(engine) ?? []))];
  const unmarked = engines.filter((engine) => !engineMarkKey(engine)).map(label);
  return (
    <span title={names} className="inline-flex items-center gap-1.5">
      {marks.length ? (
        <span aria-hidden className="inline-flex items-center -space-x-1">
          {marks.map((key) => (
            <span key={key} className="bg-panel ring-panel inline-flex rounded-full ring-2">
              <GlyphMark glyph={key} />
            </span>
          ))}
        </span>
      ) : null}
      {unmarked.length ? <span aria-hidden>{unmarked.join(', ')}</span> : null}
      <span className="sr-only">{names}</span>
    </span>
  );
}
