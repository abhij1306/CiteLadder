import type { ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { Drawer } from '@/components/ui/drawer';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { LedgerItem, LedgerList } from '@/components/ui/ledger-list';
import { Text } from '@/components/ui/typography';
import { commerceMutations } from '@/lib/api/commerce';
import { pluralCount } from '@/lib/format';
import { buyerStageLabels } from '@/lib/prompts/forms';
import { useGenerateBuyerPrompts } from '@/lib/products/use-generate-buyer-prompts';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';
import type { BuyerPrompt } from '@citeladder/contracts/commerce-suite';
import { Notice } from '@/components/ui/notice';
import { Sparkles } from '@/lib/icons';
import { Icon } from '@/components/ui/icon';
import { PromptApproval } from './prompt-approval';

function matrixCoverage(rows: readonly BuyerPrompt[]) {
  const organic = rows.filter((row) => !row.branded && row.context && row.buyer_stage);
  const contexts = [...new Set(organic.map((row) => row.context))];
  const stages = [...new Set(organic.map((row) => row.buyer_stage))];
  return {
    contexts,
    stages,
    organic,
    branded: rows.filter((row) => row.branded),
    other: rows.filter((row) => !row.branded && !(row.context && row.buyer_stage)),
    filledCells: new Set(organic.map((row) => `${row.context}|${row.buyer_stage}`)).size,
  };
}

export function CategoryMatrixSheet({
  projectId,
  categoryId,
  categoryLabel,
  rows,
  open,
  onOpenChange,
  picker,
  onLaunch,
}: Readonly<{
  projectId: string;
  categoryId: string;
  categoryLabel: string;
  rows: readonly BuyerPrompt[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  picker?: ReactNode;
  onLaunch?: (approved: readonly string[]) => void;
}>) {
  const approved = rows.flatMap((row) => (row.enabled ? [row.id] : []));
  const scope = { workspaceId: useActiveWorkspaceId(), projectId };
  const { generate: generateMatrix, mutation: generate } = useGenerateBuyerPrompts(scope);
  const decide = useMutation(commerceMutations.decideBuyerPrompt(scope));
  const coverage = matrixCoverage(rows);
  const busy = generate.isPending || decide.isPending;
  const canRun = useWorkspaceCapability('run');
  const canWrite = useWorkspaceCapability('write');
  const toggle = (row: BuyerPrompt) => (
    <PromptApproval
      enabled={row.enabled}
      disabled={busy}
      onDecide={canWrite ? (approved) => decide.mutate({ id: row.id, approved }) : undefined}
    />
  );
  const list = (title: string, items: readonly BuyerPrompt[]) =>
    items.length ? (
      <Section>
        <SectionHeader>
          <SectionTitle level={3}>{title}</SectionTitle>
        </SectionHeader>
        <LedgerList>
          {items.map((row) => (
            <LedgerItem
              key={row.id}
              title={row.text}
              caption={
                row.context
                  ? [row.context, row.buyer_stage && buyerStageLabels[row.buyer_stage]]
                      .filter(Boolean)
                      .join(', ')
                  : undefined
              }
              meta={toggle(row)}
            />
          ))}
        </LedgerList>
      </Section>
    ) : null;
  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="Shopping prompts"
      eyebrow={categoryLabel}
      footer={
        canRun ? (
          <>
            <Button
              pending={generate.isPending}
              pendingLabel="Generating…"
              variant="primary"
              disabled={busy}
              onClick={() => generateMatrix({ targets: [{ kind: 'category', id: categoryId }] })}
            >
              <Icon icon={Sparkles} />
              Generate matrix
            </Button>
            {onLaunch ? (
              <Button
                variant="secondary"
                disabled={busy || !approved.length}
                onClick={() => onLaunch(approved)}
              >
                Review and launch
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      <>
        {picker}
        <Notice kind="mutation" error={generate.error} act="generate shopping prompts" />
        <Notice kind="mutation" error={decide.error} act="update the shopping prompt" />
        <Text as="p" variant="description" aria-label="Matrix coverage">
          {coverage.contexts.length
            ? `${pluralCount(coverage.contexts.length, 'context')} × ${pluralCount(coverage.stages.length, 'stage')} (${coverage.filledCells} of ${coverage.contexts.length * coverage.stages.length} filled) · ${coverage.branded.length} branded`
            : 'No matrix yet for this category.'}
        </Text>
        {list('Buyer contexts × stages', coverage.organic)}
        {list('Branded comparisons', coverage.branded)}
        {list('Other prompts', coverage.other)}
      </>
    </Drawer>
  );
}
