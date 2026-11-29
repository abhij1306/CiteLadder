import {
  overrideVerdictSchema,
  type AccuracyClaim,
  type OverrideVerdict,
} from '@citeladder/contracts/fact-checking';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Stack } from '@/components/ui/layout';
import { Notice } from '@/components/ui/notice';
import { RadioGroup } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/components/ui/toast';
import { humanizeApiError } from '@/lib/api/errors';
import { visibilityMutations } from '@/lib/api/visibility-queries';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { VERDICT_LABELS } from '@/lib/visibility/accuracy';

type VerdictClaim = Pick<AccuracyClaim, 'quote' | 'verdict' | 'verdict_id'>;

const OPTIONS = overrideVerdictSchema.options.map((value) => ({
  value,
  label: VERDICT_LABELS[value],
}));

function initialVerdict(claim: VerdictClaim): OverrideVerdict {
  const current = overrideVerdictSchema.safeParse(claim.verdict);
  return current.success ? current.data : 'supported';
}

export function VerdictDialog({
  claim,
  onClose,
}: Readonly<{ claim: VerdictClaim; onClose: () => void }>) {
  const { notify } = useToast();
  const { workspaceId, projectId } = useProjectScope();
  const override = useMutation(visibilityMutations.overrideVerdict({ workspaceId, projectId }));
  const [verdict, setVerdict] = useState(() => initialVerdict(claim));
  const [note, setNote] = useState('');
  const unchanged = verdict === claim.verdict;
  const save = () => {
    if (!claim.verdict_id || unchanged) return;
    override.mutate(
      { verdictId: claim.verdict_id, input: { verdict, note: note.trim() || null } },
      {
        onSuccess: () => {
          notify('Verdict changed', `Accuracy now counts it as ${VERDICT_LABELS[verdict]}.`);
          onClose();
        },
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Change verdict"
      description={`“${claim.quote}”`}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            pending={override.isPending}
            disabled={unchanged}
            onClick={save}
          >
            Save verdict
          </Button>
        </>
      }
    >
      {override.isError ? (
        <Notice tone="negative">
          {humanizeApiError(override.error, "Couldn't save the verdict. Try again.").message}
        </Notice>
      ) : null}
      <Stack gap="workspace">
        <RadioGroup
          ariaLabel="Verdict"
          variant="inline"
          value={verdict}
          onValueChange={setVerdict}
          options={OPTIONS}
        />
        <Field label="Note" hint="Optional">
          {(props) => (
            <Textarea
              {...props}
              rows={3}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          )}
        </Field>
      </Stack>
    </Dialog>
  );
}
