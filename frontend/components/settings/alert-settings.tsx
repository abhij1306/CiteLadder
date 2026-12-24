import { StaleNotice } from '@/components/ui/retained-read';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import {
  ALERT_RECIPIENTS_MAX,
  ALERT_THRESHOLD_MAX,
  type AlertSettings,
} from '@citeladder/contracts/alerts';

import { Button } from '@/components/ui/button';
import { ChecklistField } from '@/components/ui/checklist-field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { SectionStack } from '@/components/ui/section';
import { SettingRow, SettingRows, SettingsGroup } from '@/components/ui/setting-row';
import { screenState, StateBlock } from '@/components/ui/state-block';
import { Switch } from '@/components/ui/switch';
import { alertMutations, alertQueries } from '@/lib/api/alerts';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';
import {
  ALERT_RULE_COPY,
  alertForm,
  alertRequest,
  invalidThresholds,
  ruleDraft,
  type AlertForm,
  type AlertRuleDraft,
} from '@/lib/settings/alert-form';

import { AlertWebhook } from './alert-webhook';

function AlertRules({
  settings,
  form,
  disabled,
  onRule,
}: Readonly<{
  settings: AlertSettings;
  form: AlertForm;
  disabled: boolean;
  onRule: (kind: AlertSettings['rules'][number]['kind'], draft: AlertRuleDraft) => void;
}>) {
  const invalid = new Set(invalidThresholds(settings, form));
  return (
    <SettingsGroup title="Alert rules">
      <SettingRows>
        {settings.rules.map((rule) => {
          const copy = ALERT_RULE_COPY[rule.kind];
          const draft = ruleDraft(form, rule.kind);
          return (
            <SettingRow
              key={rule.kind}
              label={copy.label}
              description={copy.unit}
              action={
                <>
                  {rule.default_threshold === null ? null : (
                    <Input
                      width="quantity"
                      inputMode="decimal"
                      aria-label={`${copy.label} threshold`}
                      aria-invalid={invalid.has(rule.kind) || undefined}
                      value={draft.threshold}
                      disabled={disabled || !draft.enabled}
                      onChange={(event) =>
                        onRule(rule.kind, { ...draft, threshold: event.target.value })
                      }
                    />
                  )}
                  <Switch
                    label={copy.label}
                    checked={draft.enabled}
                    disabled={disabled}
                    onCheckedChange={(enabled) => onRule(rule.kind, { ...draft, enabled })}
                  />
                </>
              }
            />
          );
        })}
      </SettingRows>
      {invalid.size ? (
        <Notice tone="negative">{`Thresholds are numbers from 0 to ${ALERT_THRESHOLD_MAX}.`}</Notice>
      ) : null}
    </SettingsGroup>
  );
}

function AlertEditor({
  projectId,
  settings,
}: Readonly<{ projectId: string; settings: AlertSettings }>) {
  const canWrite = useWorkspaceCapability('write');
  const [edit, setEdit] = useState<AlertForm | null>(null);
  const save = useMutation(alertMutations.save(projectId));
  const form = edit ?? alertForm(settings);
  const disabled = !canWrite || save.isPending;
  const update = (next: Partial<AlertForm>) => setEdit({ ...form, ...next });
  const submit = () => {
    const submitted = form;
    save.mutate(alertRequest(settings, submitted), {
      onSuccess: () => setEdit((current) => (current === submitted ? null : current)),
    });
  };
  return (
    <>
      <AlertRules
        settings={settings}
        form={form}
        disabled={disabled}
        onRule={(kind, draft) => update({ rules: new Map(form.rules).set(kind, draft) })}
      />
      <SettingsGroup title="Recipients">
        <Notice kind="mutation" error={save.error} act="save the alert settings" />
        <SettingRows
          foot={
            canWrite ? (
              <Button
                variant="primary"
                pending={save.isPending}
                disabled={
                  edit === null ||
                  invalidThresholds(settings, form).length > 0 ||
                  form.recipients.length > ALERT_RECIPIENTS_MAX
                }
                onClick={submit}
              >
                Save alerts
              </Button>
            ) : null
          }
        >
          <ChecklistField
            label="Email"
            items={settings.members.map((member) => ({
              id: member.user_id,
              label: member.email,
              checked: form.recipients.includes(member.user_id),
              disabled,
            }))}
            onToggle={(id) =>
              update({
                recipients: form.recipients.includes(id)
                  ? form.recipients.filter((recipient) => recipient !== id)
                  : [...form.recipients, id],
              })
            }
            empty="No members"
          />
          <SettingRow
            label="Slack"
            description={settings.slack.webhook_set ? null : 'No webhook'}
            action={
              <Switch
                label="Send alerts to Slack"
                checked={form.slack}
                disabled={disabled || (!settings.slack.webhook_set && !form.slack)}
                onCheckedChange={(slack) => update({ slack })}
              />
            }
          />
        </SettingRows>
      </SettingsGroup>
      <AlertWebhook webhookSet={settings.slack.webhook_set} />
    </>
  );
}

function ProjectAlerts({ projectId }: Readonly<{ projectId: string }>) {
  const query = useQuery(alertQueries.settings(projectId));
  const state = screenState(query, { subject: 'alert settings', shape: { kind: 'list', rows: 6 } });
  if (state.kind === 'state')
    return (
      <SettingsGroup title="Alert rules">
        <StateBlock {...state.state} />
      </SettingsGroup>
    );
  return (
    <>
      <StaleNotice read={query} subject="alert settings" />
      <AlertEditor projectId={projectId} settings={state.data} />
    </>
  );
}

export function AlertSettingsPanel() {
  const { activeProject } = useProjectContext();
  return (
    <SectionStack>
      {activeProject ? (
        <ProjectAlerts key={activeProject.id} projectId={activeProject.id} />
      ) : (
        <SettingsGroup title="Alert rules">
          <StateBlock kind="empty" inline message="No project is selected." />
        </SettingsGroup>
      )}
    </SectionStack>
  );
}
