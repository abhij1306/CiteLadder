import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Notice } from '@/components/ui/notice';
import {
  webAnalyticsMutations,
  webAnalyticsQueries,
  type WebAnalyticsPath,
  type WebAnalyticsRange,
  type WebAnalyticsView,
  type WebAnalyticsViewInput,
} from '@/lib/api/web-analytics';
import { ChevronDown, Plus, Trash2 } from '@/lib/icons';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { WEB_ANALYTICS_PATHS } from '@/lib/web-analytics/views';

type Current = Omit<WebAnalyticsViewInput, 'name'>;

const SAVABLE_PATHS: readonly WebAnalyticsPath[] = [
  WEB_ANALYTICS_PATHS.overview,
  WEB_ANALYTICS_PATHS.sources,
  WEB_ANALYTICS_PATHS.geography,
  WEB_ANALYTICS_PATHS.systems,
];

function viewHref(view: Current): string {
  const params = new URLSearchParams({ range: view.range });
  if (view.channel) params.set('channel', view.channel);
  if (view.tab) params.set('tab', view.tab);
  return `${view.path}?${params.toString()}`;
}

const sameView = (view: WebAnalyticsView, current: Current) =>
  view.path === current.path &&
  view.range === current.range &&
  view.channel === current.channel &&
  view.tab === current.tab;

function useCurrentView(range: WebAnalyticsRange, channel: string | null): Current | null {
  const location = useLocation();
  const path = SAVABLE_PATHS.find((candidate) => candidate === location.pathname);
  if (path === undefined) return null;
  const tab = new URLSearchParams(location.search).get('tab');
  return { path, range, channel, tab };
}

function SaveViewDialog({
  current,
  open,
  onClose,
}: Readonly<{ current: Current; open: boolean; onClose: () => void }>) {
  const scope = useProjectScope();
  const [name, setName] = useState('');
  const save = useMutation(webAnalyticsMutations.saveView(scope));
  const close = () => {
    setName('');
    save.reset();
    onClose();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title="Save this view"
      description="Saves the page, period, channel and tab for everyone in this project."
      footer={
        <Button
          variant="primary"
          pending={save.isPending}
          disabled={name.trim() === ''}
          onClick={() => save.mutate({ ...current, name }, { onSuccess: close })}
        >
          Save view
        </Button>
      }
    >
      <Field label="Name" required>
        {(props) => (
          <Input
            {...props}
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Notice kind="mutation" error={save.error} act="save the view" />
    </Dialog>
  );
}

function ViewItems({
  items,
  active,
  onApply,
  onSave,
  onDelete,
}: Readonly<{
  items: readonly WebAnalyticsView[];
  active: WebAnalyticsView | undefined;
  onApply: (view: WebAnalyticsView) => void;
  onSave: (() => void) | null;
  onDelete: ((view: WebAnalyticsView) => void) | null;
}>) {
  const actions = onSave !== null || (onDelete !== null && active !== undefined);
  return (
    <>
      {items.map((view) => (
        <MenuItem key={view.id} selected={view.id === active?.id} onSelect={() => onApply(view)}>
          {view.name}
        </MenuItem>
      ))}
      {items.length > 0 && actions ? <MenuSeparator /> : null}
      {onSave ? (
        <MenuItem icon={<Icon icon={Plus} />} onSelect={onSave}>
          Save current view
        </MenuItem>
      ) : null}
      {onDelete && active ? (
        <MenuItem danger icon={<Icon icon={Trash2} />} onSelect={() => onDelete(active)}>
          {`Delete “${active.name}”`}
        </MenuItem>
      ) : null}
      {items.length === 0 && !actions ? <MenuItem disabled>No saved views yet</MenuItem> : null}
    </>
  );
}

export function SavedViews({
  range,
  channel,
}: Readonly<{ range: WebAnalyticsRange; channel: string | null }>) {
  const scope = useProjectScope();
  const navigate = useNavigate();
  const mayWrite = useWorkspaceCapability('write');
  const current = useCurrentView(range, channel);
  const views = useQuery(webAnalyticsQueries.views(scope));
  const remove = useMutation(webAnalyticsMutations.deleteView(scope));
  const [saving, setSaving] = useState(false);
  const items = views.data?.items ?? [];
  const active = current ? items.find((view) => sameView(view, current)) : undefined;
  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="secondary">
            {active?.name ?? 'Saved views'}
            <Icon icon={ChevronDown} />
          </Button>
        </MenuTrigger>
        <MenuContent align="end">
          <ViewItems
            items={items}
            active={active}
            onApply={(view) => void navigate(viewHref(view))}
            onSave={mayWrite && current ? () => setSaving(true) : null}
            onDelete={mayWrite ? (view) => remove.mutate(view.id) : null}
          />
        </MenuContent>
      </Menu>
      {current ? (
        <SaveViewDialog current={current} open={saving} onClose={() => setSaving(false)} />
      ) : null}
    </>
  );
}
