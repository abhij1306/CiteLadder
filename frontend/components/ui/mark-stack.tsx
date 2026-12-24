import { useReducer } from 'react';

import { BrandMark, hasMark, type LogoSource } from '@/components/ui/brand-mark';
import { Inline } from '@/components/ui/layout';
import { Pressable } from '@/components/ui/pressable';
import { Tooltip } from '@/components/ui/tooltip';
import { Text } from '@/components/ui/typography';
import { MEDIA } from '@/lib/breakpoints';
import { useMediaQuery } from '@/lib/use-media-query';

export type StackedMark = Readonly<{ key: string; tip: string; mark: LogoSource }>;

function More({
  more,
  names,
  alone,
}: Readonly<{ more: number; names: readonly string[]; alone: boolean }>) {
  if (more <= 0) return null;
  if (alone)
    return (
      <Text variant="caption" numeric>
        {more}
        {names.length ? <span className="sr-only">, with {names.join(', ')}</span> : null}
      </Text>
    );
  return (
    <Text variant="caption" numeric>
      +{more}
      <span className="sr-only"> more{names.length ? `, with ${names.join(', ')}` : ''}</span>
    </Text>
  );
}

function stackName(marks: readonly StackedMark[], more: number) {
  const names = marks.map(({ mark }) => mark.name);
  return (more > 0 ? [...names, `+${more} more`] : names).join(', ');
}

export function MarkStack({
  marks: given,
  more: beyond,
}: Readonly<{ marks: readonly StackedMark[]; more: number }>) {
  const coarse = useMediaQuery(MEDIA.coarse);
  const [, onFailed] = useReducer((failures: number) => failures + 1, 0);
  const marks = given.filter(({ mark }) => hasMark(mark, 'inline'));
  const unseen = given.filter((entry) => !marks.includes(entry));
  const more = beyond + unseen.length;
  const rest = (
    <More more={more} names={unseen.map(({ mark }) => mark.name)} alone={marks.length === 0} />
  );
  if (coarse && marks.length > 0) {
    return (
      <Tooltip reach="tap" content={marks.map(({ tip }) => tip).join(' · ')}>
        <Pressable box="hit" aria-label={stackName(marks, more)}>
          <Inline as="span" gap="tight">
            {marks.map(({ key, mark }) => (
              <BrandMark key={key} {...mark} onFailed={onFailed} placement="inline" />
            ))}
            {rest}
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
            <BrandMark {...mark} onFailed={onFailed} placement="inline" />
          </Pressable>
        </Tooltip>
      ))}
      {rest}
    </Inline>
  );
}
