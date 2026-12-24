import { zodResolver } from '@hookform/resolvers/zod';
import { useMemo } from 'react';
import { Controller, useForm } from 'react-hook-form';

import { Button } from '@/components/ui/button';
import type { MutationNotice as MutationNoticeData } from '@/lib/api/mutation-notice';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Stack, Columns } from '@/components/ui/layout';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { Prompt, PromptFormLimits, Topic } from '@citeladder/contracts';
import {
  buyerStageLabels,
  buyerStageValues,
  emptyPromptForm,
  intentLabels,
  intentValues,
  promptFormSchema,
  promptToFormValues,
  type PromptFormValues,
} from '@/lib/prompts/forms';
import { Notice } from '@/components/ui/notice';

const INTENT_OPTIONS = intentValues.map((value) => ({
  value,
  label: intentLabels[value],
}));
const STAGE_OPTIONS = buyerStageValues.map((value) => ({
  value,
  label: buyerStageLabels[value],
}));

/**
 * Add / edit prompt dialog. react-hook-form + zod; the same form serves
 * create (no `prompt`) and edit (prefilled from `prompt`). It asks for the
 * prompt and its topic, plus its intent, buyer stage and persona tags when editing,
 * and hands the validated values to `onSubmit`, whose
 * owner maps them to a create or an update payload.
 */
/** Saving wins over both; otherwise the verb follows which dialog this is. */
function submitLabel(saving: boolean | undefined, editing: boolean): string {
  if (saving) return 'Saving…';
  return editing ? 'Save changes' : 'Save prompt';
}

export function PromptFormDialog({
  open,
  onOpenChange,
  prompt,
  topics,
  defaultTopicId,
  onSubmit,
  isSaving,
  error,
  limits,
}: Readonly<{
  limits: Pick<PromptFormLimits, 'persona_max_chars'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prompt?: Prompt;
  topics: readonly Topic[];
  defaultTopicId: string | null;
  onSubmit: (values: PromptFormValues) => Promise<void> | void;
  isSaving?: boolean;
  error?: MutationNoticeData;
}>) {
  const isEdit = Boolean(prompt);
  const initialValues = useMemo(
    () => (prompt ? promptToFormValues(prompt) : emptyPromptForm(defaultTopicId)),
    [prompt, defaultTopicId],
  );
  const personaMaxChars = limits.persona_max_chars;
  const schema = useMemo(
    () => promptFormSchema({ persona_max_chars: personaMaxChars }),
    [personaMaxChars],
  );
  const {
    register,
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<PromptFormValues>({
    resolver: zodResolver(schema),
    values: initialValues,
  });

  const submit = handleSubmit(async (values) => {
    if (!isSaving) await onSubmit(values);
  });

  const handleOpenChange = (next: boolean) => {
    if (!next) reset(initialValues);
    onOpenChange(next);
  };

  const topicOptions = [
    { value: '', label: 'No topic' },
    ...topics.map((topic) => ({ value: topic.id, label: topic.name })),
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      title={isEdit ? 'Edit prompt' : 'Write a prompt'}
      footer={
        <>
          <Button variant="quiet" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={submit}
            pending={isSaving}
            pendingLabel={submitLabel(true, isEdit)}
          >
            {submitLabel(false, isEdit)}
          </Button>
        </>
      }
    >
      {error ? <Notice kind="mutation" notice={error} /> : null}
      <form noValidate onSubmit={submit}>
        <Stack gap="workspace">
          <Field label="Topic">
            {(props) => (
              <Controller
                control={control}
                name="topicId"
                render={({ field }) => (
                  <Select
                    {...props}
                    value={field.value}
                    onValueChange={field.onChange}
                    options={topicOptions}
                  />
                )}
              />
            )}
          </Field>

          <Field label="Prompt" required error={errors.text?.message}>
            {(props) => (
              <Textarea
                {...props}
                {...register('text')}
                placeholder="What are the best running shoes for flat feet?"
              />
            )}
          </Field>

          {isEdit ? (
            <Columns template="halves-desktop" gap="workspace">
              <Field label="Intent">
                {(props) => (
                  <Controller
                    control={control}
                    name="intent"
                    render={({ field }) => (
                      <Select
                        {...props}
                        value={field.value}
                        onValueChange={field.onChange}
                        options={INTENT_OPTIONS}
                      />
                    )}
                  />
                )}
              </Field>
              <Field label="Buyer stage">
                {(props) => (
                  <Controller
                    control={control}
                    name="buyerStage"
                    render={({ field }) => (
                      <Select
                        {...props}
                        value={field.value}
                        onValueChange={field.onChange}
                        options={STAGE_OPTIONS}
                      />
                    )}
                  />
                )}
              </Field>
              <Field label="Persona" error={errors.persona?.message} wide>
                {(props) => (
                  <Input {...props} {...register('persona')} placeholder="Marathon runners" />
                )}
              </Field>
            </Columns>
          ) : null}
        </Stack>
      </form>
    </Dialog>
  );
}
