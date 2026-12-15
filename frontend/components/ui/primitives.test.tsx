import { render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { Field } from './field';
import { Input } from './input';
import { PageBody } from './page-chrome';
import { ProgressMeter } from '@/components/ui/progress-meter';
import { BusyRung } from '@/components/ui/rung-meter';
import { StateBlock } from './state-block';
import { Select } from '@/components/ui/select';

describe('Input + Field', () => {
  it('wires label to input via generated id, and surfaces errors', () => {
    render(
      <Field label="Email" error="Required">
        {(fieldProps) => <Input placeholder="you@co" {...fieldProps} />}
      </Field>,
    );
    const input = screen.getByPlaceholderText('you@co');
    const label = screen.getByText('Email');
    expect(label).toHaveAttribute('for', input.id);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Required');
  });

  it('says a field is required through the control, not the asterisk', () => {
    render(
      <Field label="Email" required>
        {(fieldProps) => <Input {...fieldProps} />}
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeRequired();
  });

  it('forwards the ref to the native input inside an adorned frame', () => {
    const ref = createRef<HTMLInputElement>();
    render(<Input ref={ref} aria-label="Search" startContent={<span>S</span>} />);
    expect(ref.current).toBe(screen.getByRole('textbox', { name: 'Search' }));
  });
});

describe('Select', () => {
  it('shows the placeholder for an empty value, and an empty option when one exists', () => {
    const choices = [{ value: 'b2b' as const, label: 'Businesses' }];
    const { rerender } = render(
      <Select<'' | 'b2b'> ariaLabel="Buyer" value="" placeholder="Not set" options={choices} />,
    );
    expect(screen.getByRole('combobox', { name: 'Buyer' })).toHaveTextContent('Not set');
    rerender(
      <Select<'' | 'b2b'>
        ariaLabel="Buyer"
        value=""
        placeholder="Not set"
        options={[{ value: '' as const, label: 'Anyone' }, ...choices]}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'Buyer' })).toHaveTextContent('Anyone');
  });
});

describe('Loading shape', () => {
  it('draws a table of blocks, never lines, and announces its verb only after the delay', async () => {
    const { container } = render(
      <StateBlock
        kind="loading"
        label="Loading prompts"
        shape={{ kind: 'table', columns: 4, rows: 3 }}
      />,
    );
    expect(container.querySelector('[data-skeleton="table"]')).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelectorAll('[data-skeleton-block]')).toHaveLength(12);
    expect(screen.queryByRole('status')).toBeNull();
    expect(await screen.findByRole('status', { name: 'Loading prompts' })).toBeVisible();
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
});

describe('Route enter', () => {
  const body = (container: HTMLElement) => container.querySelector('[data-page-body]');
  const page = (children: string) => (
    <PageBody width="full" variant="page">
      {children}
    </PageBody>
  );

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fades a page body in, but not a loading frame or the page that replaces one', () => {
    vi.useFakeTimers();
    const loading = render(
      <PageBody width="full" variant="page">
        <StateBlock kind="loading" label="Loading prompts" />
      </PageBody>,
    );
    expect(body(loading.container)).not.toHaveAttribute('data-enter');
    loading.unmount();

    const after = render(page('Loaded'));
    expect(body(after.container)).not.toHaveAttribute('data-enter');
    after.unmount();

    vi.advanceTimersByTime(1000);
    const later = render(page('Loaded'));
    expect(body(later.container)).toHaveAttribute('data-enter');
  });
});

describe('ProgressMeter', () => {
  it('names the bar by its label and speaks its value as a percentage, clamped to 100', () => {
    const { container, rerender } = render(<ProgressMeter label="Progress" value={48} />);
    const bar = screen.getByRole('progressbar', { name: 'Progress' });
    expect(bar).toHaveAttribute('value', '48');
    expect(bar).toHaveAttribute('max', '100');
    expect(bar).toHaveAttribute('aria-valuetext', '48.0%');
    expect(bar).not.toHaveAttribute('aria-busy');
    expect(screen.getByText('48.0%')).toBeInTheDocument();
    expect(
      container.querySelector<HTMLElement>('.bg-data-you')?.style.getPropertyValue('--share'),
    ).toBe('48%');

    rerender(<ProgressMeter label="Progress" value={130} />);
    expect(screen.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute('value', '100');
  });

  it('shows a background refresh only while active', () => {
    const { rerender } = render(<BusyRung active={false} label="Updating usage" />);
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    rerender(<BusyRung active label="Updating usage" />);
    expect(screen.getByRole('progressbar', { name: 'Updating usage' })).toBeInTheDocument();
  });
});
