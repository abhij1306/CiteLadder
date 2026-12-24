import { useState, type ReactNode } from 'react';

import { EngineFrame, type EngineKey } from '@/components/ui/engine-svg';
import { brandInitials } from '@/lib/brand/initials';
import { knownDarkLogo, readDarkLogo } from '@/lib/brand/logo-ink';
import { brandMarkSources } from '@/lib/brand/mark-sources';
import { cn } from '@/lib/utils';

const PLACEMENT = {
  text: {
    pixels: 14,
    box: 'size-3.5 rounded-mark text-caption-strong',
    image: 'size-3.5',
  },
  inline: {
    pixels: 16,
    box: 'size-4 rounded-mark text-caption-strong',
    image: 'size-4',
  },
  row: {
    pixels: 20,
    box: 'size-5 rounded-mark text-caption',
    image: 'size-5',
  },
  tile: {
    pixels: 16,
    box: 'bg-raised-2 size-8 rounded-control text-caption-strong',
    image: 'size-4',
  },
  header: {
    pixels: 24,
    box: 'bg-panel size-10 rounded-control text-heading',
    image: 'size-6',
  },
} as const;

export type BrandMarkPlacement = keyof typeof PLACEMENT;

const FAILURE_RETRY_MS = 5 * 60 * 1000;
const failedSources = new Map<string, number>();

function recentlyFailed(src: string) {
  const failedAt = failedSources.get(src);
  return failedAt !== undefined && Date.now() - failedAt < FAILURE_RETRY_MS;
}
const loadedSources = new Set<string>();

export type LogoSource = Readonly<{
  kind?: 'logo';
  name: string;
  logoUrl?: string | null;
  websiteUrl?: string | null;
  entity?: 'brand' | 'site';
  initials?: boolean;
  onFailed?: () => void;
}>;

type GlyphSource = Readonly<{ kind: 'glyph'; glyph: EngineKey; children: ReactNode }>;

export function BrandMark(
  props: Readonly<(LogoSource | GlyphSource) & { placement?: BrandMarkPlacement }>,
) {
  const placement = props.placement ?? 'inline';
  if (props.kind !== 'glyph') return <LogoImage source={props} placement={placement} />;
  return (
    <MarkFrame placement={placement} glyph>
      <EngineFrame engine={props.glyph} size={placement} flow="block">
        {props.children}
      </EngineFrame>
    </MarkFrame>
  );
}

function MarkFrame({
  placement,
  glyph = false,
  children,
}: Readonly<{ placement: BrandMarkPlacement; glyph?: boolean; children: ReactNode }>) {
  const spec = PLACEMENT[placement];
  return (
    <span
      aria-hidden
      data-brand-mark={placement}
      className={cn(
        'grid shrink-0 place-items-center',
        glyph && placement !== 'tile' ? spec.image : ['overflow-hidden', spec.box],
      )}
    >
      {children}
    </span>
  );
}

export function hasMark(source: LogoSource, placement: BrandMarkPlacement): boolean {
  if (source.initials ?? true) return true;
  return brandMarkSources({ ...source, pixels: PLACEMENT[placement].pixels }).some(
    (src) => !recentlyFailed(src),
  );
}

function LogoImage({
  source: { name, logoUrl, websiteUrl, entity = 'brand', initials = true, onFailed },
  placement,
}: Readonly<{ source: LogoSource; placement: BrandMarkPlacement }>) {
  const [failedHere, setFailedHere] = useState<readonly string[]>([]);
  const [darkSource, setDarkSource] = useState<string | null>(null);
  const spec = PLACEMENT[placement];
  const src = brandMarkSources({ logoUrl, websiteUrl, pixels: spec.pixels }).find(
    (candidate) => !failedHere.includes(candidate) && !recentlyFailed(candidate),
  );
  const [letter = '?'] = brandInitials(name.replace(/^www\./u, ''));
  if (!src && !initials) return null;
  if (src)
    return (
      <MarkFrame placement={placement}>
        <img
          key={src}
          src={src}
          alt=""
          data-logo-ink={darkSource === src || knownDarkLogo(src) ? 'dark' : undefined}
          width={spec.pixels}
          height={spec.pixels}
          decoding={loadedSources.has(src) ? 'sync' : 'async'}
          className={cn(
            'block object-contain',
            spec.image,
            placement !== 'header' && 'rounded-mark',
          )}
          onLoad={(event) => {
            loadedSources.add(src);
            if (readDarkLogo(event.currentTarget, src)) setDarkSource(src);
          }}
          onError={() => {
            failedSources.set(src, Date.now());
            setFailedHere((current) => [...current, src]);
            onFailed?.();
          }}
        />
      </MarkFrame>
    );
  return (
    <MarkFrame placement={placement}>
      <span
        className={cn(
          'grid place-items-center font-emphasis uppercase',
          entity === 'site'
            ? 'border-control-line text-ink-2 rounded-mark border'
            : 'bg-mark-ink text-on-ink',
          placement === 'header' ? 'size-full' : spec.image,
        )}
      >
        {letter}
      </span>
    </MarkFrame>
  );
}
