import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import { CsvImportDialog } from './csv-import-dialog';

const limits = { import_rows_max: 500, persona_max_chars: 120 };

function renderDialog(
  onImport: (rows: unknown[]) => Promise<void> | void = vi.fn(),
  onCheck: (rows: unknown[]) => Promise<number[]> = () => Promise.resolve([]),
) {
  render(
    <CsvImportDialog
      open
      onOpenChange={vi.fn()}
      onImport={onImport}
      onCheck={onCheck}
      isImporting={false}
      limits={limits}
    />,
  );
}

describe('CsvImportDialog file flow', () => {
  it('previews topic and prompt, then imports only the importable rows', async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    renderDialog(onImport);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('');

    await user.upload(
      screen.getByLabelText('CSV file'),
      new File(['topic,prompt\nBikes,How do I choose a bike?\nBikes,'], 'prompts.csv', {
        type: 'text/csv',
      }),
    );

    expect(await screen.findByText('How do I choose a bike?')).toBeInTheDocument();
    expect(screen.getByText('Prompt is required.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Parsed 2 rows from prompts.csv. 1 skipped');
    await user.click(screen.getByRole('button', { name: 'Import 1 prompt' }));
    expect(onImport).toHaveBeenCalledWith([
      expect.objectContaining({ text: 'How do I choose a bike?', topic: 'Bikes' }),
    ]);
  });

  it('marks rows the check could not match, lists them first and still imports them', async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    const onCheck = vi.fn(() => Promise.resolve([1]));
    renderDialog(onImport, onCheck);

    await user.upload(
      screen.getByLabelText('CSV file'),
      new File(
        ['topic,prompt\nBikes,How do I choose a bike?\nTravel,Cheapest flights to Lisbon\n'],
        'prompts.csv',
        { type: 'text/csv' },
      ),
    );

    expect(
      await screen.findByText(
        '1 prompt doesn’t match this brand’s products or topics. Check it before importing.',
      ),
    ).toBeInTheDocument();
    expect(onCheck).toHaveBeenCalledWith([
      { text: 'How do I choose a bike?', topic: 'Bikes' },
      { text: 'Cheapest flights to Lisbon', topic: 'Travel' },
    ]);
    const [, first, second] = screen.getAllByRole('row');
    expect(first).toHaveTextContent('Cheapest flights to Lisbon');
    expect(first).toHaveTextContent('Check');
    expect(second).toHaveTextContent('Ready');
    await user.click(screen.getByRole('button', { name: 'Import 2 prompts' }));
    expect(onImport).toHaveBeenCalledWith([
      expect.objectContaining({ text: 'How do I choose a bike?' }),
      expect.objectContaining({ text: 'Cheapest flights to Lisbon' }),
    ]);
  });

  it('holds Import until the check answers, and lets a failed check still import', async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    let fail: (reason: Error) => void = () => undefined;
    const onCheck = vi.fn(
      () =>
        new Promise<number[]>((_resolve, reject) => {
          fail = reject;
        }),
    );
    renderDialog(onImport, onCheck);

    await user.upload(
      screen.getByLabelText('CSV file'),
      new File(['topic,prompt\nBikes,How do I choose a bike?\n'], 'prompts.csv', {
        type: 'text/csv',
      }),
    );

    const button = await screen.findByRole('button', { name: 'Import 1 prompt' });
    await vi.waitFor(() => expect(onCheck).toHaveBeenCalled());
    expect(button).toBeDisabled();
    fail(new Error('offline'));
    expect(
      await screen.findByText(
        'Couldn’t check these prompts against this brand’s products or topics. You can still import them.',
      ),
    ).toBeInTheDocument();
    await user.click(button);
    expect(onImport).toHaveBeenCalledWith([
      expect.objectContaining({ text: 'How do I choose a bike?' }),
    ]);
  });

  it('refuses a Windows-1252 file before previewing or importing anything', async () => {
    const user = userEvent.setup();
    renderDialog();

    const bytes = new Uint8Array([
      ...new TextEncoder().encode('topic,prompt\nCaf'),
      0xe9,
      ...new TextEncoder().encode('s,Best caf'),
      0xe9,
      ...new TextEncoder().encode(' near me?\n'),
    ]);
    await user.upload(
      screen.getByLabelText('CSV file'),
      new File([bytes], 'prompts.csv', { type: 'text/csv' }),
    );

    expect(
      await screen.findByText('This file is not UTF-8 text. Save as CSV UTF-8 and upload again.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Parsed rows' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import 0 prompts' })).toBeDisabled();
  });

  it('sends one import when the button is clicked twice before it settles', async () => {
    const user = userEvent.setup();
    let settle: () => void = () => {};
    const onImport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    renderDialog(onImport);
    await user.upload(
      screen.getByLabelText('CSV file'),
      new File(['topic,prompt\nBikes,How do I choose a bike?\n'], 'prompts.csv', {
        type: 'text/csv',
      }),
    );
    const button = await screen.findByRole('button', { name: 'Import 1 prompt' });

    await user.dblClick(button);
    settle();

    expect(onImport).toHaveBeenCalledTimes(1);
  });
});
