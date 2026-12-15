import { BarList } from '@/components/ui/bar-list';
import { SectionContent, TitledSection } from '@/components/ui/section';
import { Text } from '@/components/ui/typography';
import { formatCount } from '@/lib/format';

export function CountBars({
  title,
  heads,
  rows,
  empty,
}: Readonly<{
  title: string;
  heads: readonly [string, string];
  rows: readonly Readonly<{ key: string; count: number }>[];
  empty: string;
}>) {
  return (
    <TitledSection title={title}>
      <SectionContent>
        {rows.length ? (
          <BarList
            label={title}
            heads={heads}
            rows={rows.map((row) => ({
              key: row.key,
              label: row.key,
              value: row.count,
              figure: formatCount(row.count),
            }))}
          />
        ) : (
          <Text variant="description">{empty}</Text>
        )}
      </SectionContent>
    </TitledSection>
  );
}
