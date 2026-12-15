import { BrandMark, type LogoSource } from '@/components/ui/brand-mark';
import { Inline } from '@/components/ui/layout';
import { Pressable } from '@/components/ui/pressable';
import { Tooltip } from '@/components/ui/tooltip';
import { Text } from '@/components/ui/typography';
import { MEDIA } from '@/lib/breakpoints';
import { useMediaQuery } from '@/lib/use-media-query';

export type StackedMark = Readonly<{ key: string; tip: string; mark: LogoSource }>;

function More({ more }: Readonly<{ more: number }>) {
  if (more <= 0) return null;
  return (
    <Text variant="caption" numeric>
      +{more}
      <span className="sr-only"> more</span>
    </Text>
  );
}

function stackName(marks: readonly StackedMark[], more: number) {
  const names = marks.map(({ mark }) => mark.name);
  return (more > 0 ? [...names, `+${more} more`] : names).join(', ');
}

export function MarkStack({
  marks,
  more,
}: Readonly<{ marks: readonly StackedMark[]; more: number }>) {
  const coarse = useMediaQuery(MEDIA.coarse);
  if (coarse && marks.length > 0) {
    return (
      <Tooltip reach="tap" content={marks.map(({ tip }) => tip).join(' · ')}>
        <Pressable box="hit" aria-label={stackName(marks, more)}>
          <Inline as="span" gap="tight">
            {marks.map(({ key, mark }) => (
              <BrandMark key={key} {...mark} placement="inline" />
            ))}
            <More more={more} />
          </Inline>
        </Pressable>
      </Tooltip>
    );
  }
  return (
    <Inline as="span" gap="tight">
      {marks.map(({ key, tip, mark }) => (
        <Tooltip key={key} content={tip}>
          <Pressable box="inline">
            <span className="sr-only">{mark.name}</span>
            <BrandMark {...mark} placement="inline" />
          </Pressable>
        </Tooltip>
      ))}
      <More more={more} />
    </Inline>
  );
}
