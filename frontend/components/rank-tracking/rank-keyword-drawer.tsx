import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import {
  rankDeviceSchema,
  type RankDevice,
  type RankKeywordsAdded,
  type RankTracking,
} from '@citeladder/contracts/rank-tracking';

import { Button } from '@/components/ui/button';
import { useCsvImportFile } from '@/components/ui/csv-import';
import { FilePicker } from '@/components/ui/file-picker';
import { Drawer } from '@/components/ui/drawer';
import { Field, FieldFoot } from '@/components/ui/field';
import { Stack } from '@/components/ui/layout';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/components/ui/toast';
import { mutationNoticeForError } from '@/lib/api/mutation-notice';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { rankMutations } from '@/lib/api/rank-tracking';
import { formatCount } from '@/lib/format';

import { DEVICE_LABELS } from './rank-cells';

export type KeywordIntent = 'add' | 'import';

const DEFAULT_MARKET = 'default';
const DEVICES = rankDeviceSchema.options.map((value) => ({ value, label: DEVICE_LABELS[value] }));

const TITLES = { add: 'Add keywords', import: 'Import keywords' } as const satisfies Record<
  KeywordIntent,
  string
>;

export function KeywordDrawer({
  scope,
  intent,
  markets,
  onClose,
}: Readonly<{
  scope: ProjectScope;
  intent: KeywordIntent | null;
  markets: RankTracking['markets'];
  onClose: () => void;
}>) {
  return (
    <Drawer
      open={intent !== null}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={intent ? TITLES[intent] : ''}
    >
      {intent ? (
        <KeywordForm
          key={intent}
          scope={scope}
          intent={intent}
          markets={markets}
          onDone={onClose}
        />
      ) : null}
    </Drawer>
  );
}

function addedLine(added: RankKeywordsAdded) {
  return [
    `${formatCount(added.existing)} already tracked`,
    `${formatCount(added.rejected.length)} not added`,
  ].join(' · ');
}

function KeywordForm({
  scope,
  intent,
  markets,
  onDone,
}: Readonly<{
  scope: ProjectScope;
  intent: KeywordIntent;
  markets: RankTracking['markets'];
  onDone: () => void;
}>) {
  const { notify } = useToast();
  const [text, setText] = useState('');
  const [market, setMarket] = useState(DEFAULT_MARKET);
  const [device, setDevice] = useState<RankDevice>('desktop');
  const csv = useCsvImportFile((content) => content);
  const add = useMutation(rankMutations.add(scope));
  const upload = useMutation(rankMutations.import(scope));
  const target = { market_id: market === DEFAULT_MARKET ? null : market, device };
  const keywords = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const ready = intent === 'add' ? keywords.length > 0 : Boolean(csv.parsed);
  const handlers = {
    onSuccess: (added: RankKeywordsAdded) => {
      notify(`Added ${formatCount(added.added)}`, addedLine(added), {
        tone: added.rejected.length ? 'neutral' : 'positive',
      });
      onDone();
    },
    onError: (error: unknown) =>
      notify(
        "Couldn't add the keywords",
        mutationNoticeForError(error, { action: 'add the keywords' }).message,
        { tone: 'negative' },
      ),
  };
  const submit = () =>
    intent === 'add'
      ? add.mutate({ keywords, ...target }, handlers)
      : upload.mutate({ csv: csv.parsed ?? '', ...target }, handlers);
  return (
    <Stack gap="section">
      {intent === 'add' ? (
        <Field label="Keywords" hint="One per line" required>
          {(props) => (
            <Textarea
              {...props}
              rows={8}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          )}
        </Field>
      ) : (
        <Stack gap="tight">
          <FilePicker
            label="CSV file"
            accept=".csv,text/csv"
            fileName={csv.fileName}
            onSelect={(file) => void csv.selectFile(file)}
          />
          <FieldFoot id="rank-csv-error" error={csv.readError ?? undefined} />
        </Stack>
      )}
      <Field label="Market">
        {(props) => (
          <Select
            id={props.id}
            value={market}
            onValueChange={setMarket}
            options={markets.map((option) => ({
              value: option.id ?? DEFAULT_MARKET,
              label: option.label,
            }))}
          />
        )}
      </Field>
      <Field label="Device">
        {(props) => (
          <Select<RankDevice>
            id={props.id}
            value={device}
            onValueChange={setDevice}
            options={DEVICES}
          />
        )}
      </Field>
      <Button
        variant="primary"
        disabled={!ready}
        pending={add.isPending || upload.isPending}
        onClick={submit}
      >
        {TITLES[intent]}
      </Button>
    </Stack>
  );
}
