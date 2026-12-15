import { useState } from 'react';

import { LaunchDialog } from '@/components/runs/launch-dialog';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { pluralCount } from '@/lib/format';
import { Plus } from '@/lib/icons';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { sameTarget } from '@/lib/products/targets';
import { useWorkspaceCapability } from '@/lib/project/project-context';

import { CategoryMatrixSheet } from './category-matrix-sheet';
import type { CommerceQueries } from './commerce-queries';

const generateCodec = stringUrlCodec(['closed', 'shopping'], 'closed');

export function GenerateShoppingPrompts({
  projectId,
  catalog,
  buyerPrompts,
}: Readonly<{
  projectId: string;
  catalog: CommerceQueries['catalog'];
  buyerPrompts: CommerceQueries['buyerPrompts'];
}>) {
  const [generate, setGenerate] = useUrlState('generate', generateCodec);
  const [picked, setPicked] = useState<string | null>(null);
  const [launch, setLaunch] = useState<{ ids: string[]; label: string } | null>(null);
  const canRun = useWorkspaceCapability('run');
  const categories = catalog.data?.categories ?? [];
  const category = categories.find((row) => row.id === picked) ?? categories[0];
  if (!canRun || !category) return null;
  const target = { kind: 'category', id: category.id } as const;
  const rows = (buyerPrompts.data ?? []).filter((row) => sameTarget(row.target, target));
  return (
    <>
      <Button
        variant="secondary"
        disabled={!buyerPrompts.data}
        onClick={() => setGenerate('shopping')}
      >
        <Icon icon={Plus} />
        Add prompts
      </Button>
      <CategoryMatrixSheet
        projectId={projectId}
        categoryId={category.id}
        categoryLabel={category.name}
        rows={rows}
        open={generate === 'shopping' && Boolean(buyerPrompts.data)}
        onOpenChange={(open) => setGenerate(open ? 'shopping' : 'closed')}
        onLaunch={(approved) => setLaunch({ ids: [...approved], label: category.name })}
        picker={
          <SearchableSelect
            ariaLabel="Category"
            value={category.id}
            options={categories.map((row) => ({
              value: row.id,
              label: row.name,
              detail: pluralCount(row.product_count, 'product'),
            }))}
            onChange={setPicked}
          />
        }
      />
      <LaunchDialog
        open={launch !== null}
        onOpenChange={(open) => {
          if (!open) setLaunch(null);
        }}
        projectId={projectId}
        fixedPromptIds={launch?.ids ?? []}
        promptSelectionLabel={`${pluralCount(launch?.ids.length ?? 0, 'approved prompt')} for ${launch?.label ?? category.name}`}
      />
    </>
  );
}
