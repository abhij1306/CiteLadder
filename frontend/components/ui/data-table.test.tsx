import { fireEvent, render, screen, within } from '@testing-library/react';
import { Inbox } from '@/lib/icons';
import { useState, type ComponentProps } from 'react';
import { describe, expect, it } from 'vite-plus/test';

import { Absence } from './absence';
import { Button } from './button';
import { DataTable } from './data-table';
import { queryTableState } from './state-block';
import { useTableSort } from './table-sort';

type DataTableProps = ComponentProps<typeof DataTable>;
import { TableActionsCell, TableCell, TableRow, TableSelectCell } from './table';

const PROMPTS = ['Best CRM for startups', 'Cheapest CRM for agencies'];

function SelectablePrompts() {
  const [selected, setSelected] = useState<readonly string[]>([]);
  let all: boolean | 'indeterminate' = false;
  if (selected.length === PROMPTS.length) all = true;
  else if (selected.length > 0) all = 'indeterminate';
  return (
    <DataTable
      title="Suggested prompts"
      columns={[{ key: 'prompt', label: 'Prompt' }]}
      selection={{
        all,
        noun: 'suggested prompts',
        onAllChange: (checked) => setSelected(checked ? PROMPTS : []),
      }}
    >
      {PROMPTS.map((prompt) => (
        <TableRow key={prompt}>
          <TableSelectCell
            label={`Select ${prompt}`}
            checked={selected.includes(prompt)}
            onCheckedChange={(checked) =>
              setSelected((current) =>
                checked ? [...current, prompt] : current.filter((item) => item !== prompt),
              )
            }
          />
          <TableCell>{prompt}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function SortedRuns() {
  const rows = [
    ...Array.from({ length: 11 }, (_, index) => ({ name: `Prompt ${index}`, runs: index })),
    { name: 'Prompt unmeasured', runs: null },
  ];
  const sorted = useTableSort(rows, { runs: (row) => row.runs });
  return (
    <DataTable
      title="Runs"
      paging={{ noun: 'prompts' }}
      columns={sorted.columns([
        { key: 'prompt', label: 'Prompt' },
        { key: 'runs', label: 'Runs', kind: 'number' },
      ])}
    >
      {sorted.rows.map((row) => (
        <TableRow key={row.name}>
          <TableCell>{row.name}</TableCell>
          <TableCell>{row.runs ?? 'none'}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

describe('DataTable', () => {
  it('resizes a column by dragging its head edge, writes the width into the column rules, and resets on double-click', () => {
    const { container } = render(
      <DataTable
        title="Prompts"
        columns={[
          { key: 'prompt', label: 'Prompt' },
          { key: 'runs', label: 'Runs', kind: 'number' },
        ]}
      >
        <TableRow>
          <TableCell>{PROMPTS[0]}</TableCell>
          <TableCell>3</TableCell>
        </TableRow>
      </DataTable>,
    );
    const handles = container.querySelectorAll<HTMLElement>('th [data-column-resizer]');
    expect(handles).toHaveLength(1);
    const handle = handles[0]!;
    handle.setPointerCapture = () => undefined;
    const rules = () =>
      document.adoptedStyleSheets
        .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
        .join('\n');
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(rules()).toContain('width: 200px');
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    expect(rules()).toContain('width: 200px');
    fireEvent.doubleClick(handle);
    expect(rules()).not.toContain('width: 200px');
  });

  it('keeps a dragged first column at its width by giving the slack to the last column', () => {
    const { container } = render(
      <DataTable
        title="Prompts"
        columns={[
          { key: 'prompt', label: 'Prompt', kind: 'identity' },
          { key: 'engine', label: 'Engine', width: 'category' },
          { key: 'runs', label: 'Runs', kind: 'number' },
        ]}
      >
        <TableRow>
          <TableCell>{PROMPTS[0]}</TableCell>
          <TableCell>ChatGPT</TableCell>
          <TableCell>3</TableCell>
        </TableRow>
      </DataTable>,
    );
    const rules = () =>
      document.adoptedStyleSheets
        .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
        .join('\n');
    const column = (position: number) =>
      rules()
        .split('\n')
        .find((rule) => rule.includes(`:nth-child(${position}) {`) && rule.includes('text-align'));
    expect(column(3)).toContain('width: 1px');
    const handle = container.querySelector<HTMLElement>('th:first-child [data-column-resizer]')!;
    handle.setPointerCapture = () => undefined;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(column(1)).toContain('width: 200px');
    expect(column(1)).toContain('max-width: 200px');
    expect(column(2)).toContain('width: 1px');
    expect(column(3)).toContain('width: var(--data-table-share)');
    expect(rules()).toContain('--data-table-share: 100.000%');
  });

  it('pages its rows ten at a time and sorts across pages with missing values last', () => {
    render(<SortedRuns />);
    const firstCells = () =>
      within(screen.getAllByRole('rowgroup')[1]!)
        .getAllByRole('row')
        .map((row) => within(row).getAllByRole('cell')[0]!.textContent);
    expect(firstCells()).toHaveLength(10);
    expect(screen.getByRole('status', { name: '' }).textContent).toBe('1–10 of 12 prompts');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(firstCells()).toEqual(['Prompt 10', 'Prompt unmeasured']);
    fireEvent.click(screen.getByRole('button', { name: /Runs/ }));
    expect(firstCells().slice(0, 2)).toEqual(['Prompt 10', 'Prompt 9']);
    fireEvent.click(screen.getByRole('button', { name: /Runs/ }));
    expect(firstCells().slice(0, 2)).toEqual(['Prompt 0', 'Prompt 1']);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(firstCells()).toEqual(['Prompt 10', 'Prompt unmeasured']);
  });

  it('selects every row from the header box and shows a partial selection as mixed', () => {
    render(<SelectablePrompts />);
    const all = screen.getByRole('checkbox', { name: 'Select all suggested prompts' });

    fireEvent.click(all);
    expect(screen.getByRole('checkbox', { name: 'Select Best CRM for startups' })).toBeChecked();
    expect(
      screen.getByRole('checkbox', { name: 'Select Cheapest CRM for agencies' }),
    ).toBeChecked();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Best CRM for startups' }));
    expect(all).toHaveAttribute('aria-checked', 'mixed');
  });

  it('keeps the loaded rows after a failed refresh and shows the error beside them', () => {
    const read = {
      isError: true,
      error: new Error('timeout'),
      isFetching: false,
      refetch: () => undefined,
    };
    const table = (data: readonly string[] | undefined) => (
      <DataTable
        label="Prompts"
        columns={[{ key: 'prompt', label: 'Prompt' }]}
        {...queryTableState({ ...read, data }, { subject: 'prompts' })}
      >
        {data?.map((prompt) => (
          <TableRow key={prompt}>
            <TableCell>{prompt}</TableCell>
          </TableRow>
        ))}
      </DataTable>
    );
    const { rerender } = render(table(undefined));
    expect(screen.getByText("Couldn't load prompts")).toBeVisible();
    expect(screen.queryByRole('cell', { name: 'Best CRM for startups' })).toBeNull();

    rerender(table(['Best CRM for startups']));
    expect(screen.getByRole('cell', { name: 'Best CRM for startups' })).toBeVisible();
    expect(screen.getByText("Couldn't refresh prompts")).toBeVisible();
  });

  it('replaces a paged table with its state exactly as an unpaged one, holding no row space', () => {
    const pager = {
      canPrev: false,
      canNext: false,
      onPrev: () => undefined,
      onNext: () => undefined,
      range: { from: 0, to: 0, total: 0, noun: 'signals' },
      pageSize: { value: 10, onChange: () => undefined },
    };
    const table = (paged: boolean) => (
      <DataTable
        label="Signals"
        columns={[{ key: 'query', label: 'Query' }]}
        pageSize={3}
        pager={paged ? pager : undefined}
        state={{
          kind: 'error',
          error: new Error('offline'),
          fallback: 'The request failed.',
          onRetry: () => undefined,
          title: "Couldn't load signals",
        }}
      />
    );
    const { rerender } = render(table(false));
    expect(screen.getByText("Couldn't load signals")).toBeVisible();
    expect(screen.getByRole('table', { hidden: true }).closest('[hidden]')).not.toBeNull();

    rerender(table(true));
    expect(screen.getByText("Couldn't load signals")).toBeVisible();
    expect(screen.getByRole('table', { hidden: true }).closest('[hidden]')).not.toBeNull();
    expect(screen.getByRole('table', { hidden: true }).closest('[inert]')).toBeNull();
  });

  it('draws the pager only once the rows run past one page, and never blank rows', () => {
    const table = (total: number) => (
      <DataTable
        label="Runs"
        columns={[{ key: 'run', label: 'Run' }]}
        pageSize={10}
        pager={{
          canPrev: false,
          canNext: false,
          onPrev: () => undefined,
          onNext: () => undefined,
          range: { from: 1, to: 1, total, noun: 'runs' },
          pageSize: { value: 10, onChange: () => undefined },
        }}
      >
        <TableRow>
          <TableCell>Run one</TableCell>
        </TableRow>
      </DataTable>
    );
    const { container, rerender } = render(table(1));
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);

    rerender(table(11));
    expect(screen.getByRole('button', { name: 'Next page' })).toBeInTheDocument();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('keeps the pager for a reader who picked a bigger page, even when no total is known', () => {
    const table = (pageSize: number) => (
      <DataTable
        label="Inventory"
        columns={[{ key: 'url', label: 'URL' }]}
        pageSize={pageSize}
        pager={{
          canPrev: false,
          canNext: false,
          onPrev: () => undefined,
          onNext: () => undefined,
          range: { from: 1, to: 3, cursor: true, noun: 'pages' },
          pageSize: { value: pageSize, onChange: () => undefined },
        }}
      >
        <TableRow>
          <TableCell>/pricing</TableCell>
        </TableRow>
      </DataTable>
    );
    const { rerender } = render(table(10));
    expect(screen.queryByRole('combobox', { name: 'Rows per page for pages' })).toBeNull();

    rerender(table(25));
    expect(screen.getByRole('combobox', { name: 'Rows per page for pages' })).toHaveTextContent(
      '25',
    );
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('gives an empty table over to its empty state, head included, but keeps the head for a filter', () => {
    const table = (state: DataTableProps['state']) => (
      <DataTable
        title="Referrers"
        columns={[
          { key: 'host', label: 'Host' },
          { key: 'sessions', label: 'Sessions', kind: 'number' },
        ]}
        state={state}
      />
    );
    const { rerender } = render(
      table({ kind: 'empty', inline: true, message: 'No referrers in this period.' }),
    );
    expect(screen.getByText('No referrers in this period.')).toBeVisible();
    expect(screen.queryByRole('columnheader')).toBeNull();

    rerender(table({ kind: 'empty', icon: Inbox, heading: 'No referrers yet' }));
    expect(screen.getByRole('heading', { name: 'Referrers' }).tagName).toBe('H2');
    expect(screen.getByRole('heading', { name: 'No referrers yet' }).tagName).toBe('H3');
    expect(screen.queryByRole('columnheader')).toBeNull();

    rerender(table({ kind: 'filtered', onClear: () => undefined }));
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual([
      'Host',
      'Sessions',
    ]);
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  });

  it('keeps rows whose every value is absent, with their actions and the pager', () => {
    render(
      <DataTable
        title="Pages"
        columns={[
          { key: 'page', label: 'Page', kind: 'identity' },
          { key: 'visits', label: 'Visits', kind: 'number' },
          { key: 'actions', label: 'Actions', kind: 'actions' },
        ]}
        pager={{
          range: { from: 1, to: 1, total: 2, noun: 'pages' },
          pageSize: { value: 10, onChange: () => undefined },
          canPrev: false,
          canNext: true,
          onPrev: () => undefined,
          onNext: () => undefined,
        }}
      >
        <TableRow>
          <TableCell>/pricing</TableCell>
          <TableCell numeric>
            <Absence state="not_measured" />
          </TableCell>
          <TableActionsCell>
            <Button>Open /pricing</Button>
          </TableActionsCell>
        </TableRow>
      </DataTable>,
    );
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual([
      'Page',
      'Visits',
      'Actions',
    ]);
    expect(screen.getByRole('button', { name: 'Open /pricing' })).toBeVisible();
    expect(screen.getByRole('button', { name: /next/i })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'No measurements yet' })).toBeNull();
  });

  it('cues the edge that hides columns and becomes a tab stop only while the table scrolls sideways', () => {
    const { container } = render(
      <DataTable label="Wide" columns={[{ key: 'url', label: 'URL' }]}>
        <TableRow>
          <TableCell>/pricing</TableCell>
        </TableRow>
      </DataTable>,
    );
    const frame = container.querySelector<HTMLElement>('[data-scroll-content]')!;
    const cue = container.querySelector<HTMLElement>('[data-scroll-frame]')!;
    const fades = () =>
      (['start', 'end'] as const).filter((edge) => cue.hasAttribute(`data-scroll-${edge}`));
    const layout = (scrollWidth: number, scrollLeft: number) => {
      Object.defineProperty(frame, 'clientWidth', { configurable: true, value: 400 });
      Object.defineProperty(frame, 'scrollWidth', { configurable: true, value: scrollWidth });
      Object.defineProperty(frame, 'scrollLeft', { configurable: true, value: scrollLeft });
      fireEvent.scroll(frame);
    };

    layout(400, 0);
    expect(fades()).toEqual([]);
    expect(frame).not.toHaveAttribute('tabindex');
    layout(900, 0);
    expect(fades()).toEqual(['end']);
    expect(frame).toHaveAttribute('tabindex', '0');
    expect(frame).toHaveAttribute('aria-label', 'Wide');
    expect(container.querySelector('[data-scroll-step]')).toBeNull();
    layout(900, 200);
    expect(fades()).toEqual(['end']);
    layout(900, 500);
    expect(fades()).toEqual([]);
  });
});
