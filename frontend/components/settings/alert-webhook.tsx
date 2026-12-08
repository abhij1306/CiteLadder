import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { ALERT_WEBHOOK_URL_MAX_CHARS } from '@citeladder/contracts/alerts';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { PasswordInput } from '@/components/ui/password-field';
import {
  RowAction,
  SettingField,
  SettingRow,
  SettingRows,
  SettingsGroup,
} from '@/components/ui/setting-row';
import { alertMutations } from '@/lib/api/alerts';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';

export function AlertWebhook({ webhookSet }: Readonly<{ webhookSet: boolean }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const workspaceId = useActiveWorkspaceId() ?? '';
  const [url, setUrl] = useState('');
  const [confirming, setConfirming] = useState(false);
  const save = useMutation(alertMutations.saveWebhook(workspaceId));
  const remove = useMutation(alertMutations.removeWebhook(workspaceId));
  const submitted = url.trim();
  return (
    <SettingsGroup title="Slack webhook">
      <Notice kind="mutation" error={save.error} act="save the webhook" />
      <Notice kind="mutation" error={remove.error} act="remove the webhook" />
      <SettingRows
        foot={
          canManage ? (
            <Button
              variant="primary"
              pending={save.isPending}
              disabled={!submitted}
              onClick={() =>
                save.mutate(submitted, {
                  onSuccess: () =>
                    setUrl((current) => (current.trim() === submitted ? '' : current)),
                })
              }
            >
              {webhookSet ? 'Replace webhook' : 'Save webhook'}
            </Button>
          ) : null
        }
      >
        <SettingRow
          label="Incoming webhook"
          value={webhookSet ? 'Connected' : 'Not connected'}
          action={
            canManage && webhookSet ? (
              <RowAction
                kind="delete"
                label="Remove webhook"
                onClick={() => setConfirming(true)}
                disabled={remove.isPending || save.isPending}
              />
            ) : null
          }
        />
        {canManage ? (
          <SettingField label="Webhook URL" inline="fill">
            {(field) => (
              <PasswordInput
                label="webhook URL"
                control={field}
                autoComplete="new-password"
                placeholder="https://hooks.slack.com/services/…"
                inputProps={{
                  value: url,
                  maxLength: ALERT_WEBHOOK_URL_MAX_CHARS,
                  onChange: (event) => setUrl(event.target.value),
                }}
              />
            )}
          </SettingField>
        ) : null}
      </SettingRows>
      <ConfirmDialog
        request={
          confirming
            ? {
                question: 'Remove the Slack webhook',
                body: 'Alerts stop posting to Slack in every project.',
                confirmLabel: 'Remove webhook',
                destructive: true,
                onConfirm: () =>
                  remove.mutate(undefined, { onSettled: () => setConfirming(false) }),
              }
            : null
        }
        pending={remove.isPending}
        onCancel={() => setConfirming(false)}
      />
    </SettingsGroup>
  );
}
