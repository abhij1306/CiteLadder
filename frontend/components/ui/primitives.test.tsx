import { render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it } from 'vite-plus/test';

import { Button } from './button';
import { Field } from './field';
import { Input } from './input';
import { Kbd } from './kbd';
import { ProgressMeter } from '@/components/ui/progress-meter';
import { BusyRung } from '@/components/ui/rung-meter';
import { Skeleton } from './skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './table';
import { Section, SectionContent, SectionHeader, SectionTitle } from '@/components/ui/section';
import { Select } from '@/components/ui/select';

describe('Button', () => {
  it('defaults to a non-submitting button', () => {
    render(<Button>Save</Button>);
    const btn = screen.getByRole('button', { name: 'Save' });
    expect(btn).toHaveAttribute('type', 'button');
  });
});

describe('Section', () => {
  it('renders semantic header/title/content slots', () => {
    render(
      <Section data-testid="card">
        <SectionHeader>
          <SectionTitle>Visibility</SectionTitle>
        </SectionHeader>
        <SectionContent>Body</SectionContent>
      </Section>,
    );
    expect(screen.getByText('Visibility').tagName).toBe('H2');
    expect(screen.getByText('Body')).toBeInTheDocument();
  });
});

describe('Table (dense)', () => {
  it('preserves table headers and row values', () => {
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Prompt</TableHead>
            <TableHead numeric>Score</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>How good is X?</TableCell>
            <TableCell numeric>82</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const headers = screen.getAllByRole('columnheader');
    expect(headers.map((header) => header.textContent)).toEqual(['Prompt', 'Score']);
    expect(screen.getByRole('cell', { name: 'How good is X?' })).toBeVisible();
    expect(screen.getByRole('cell', { name: '82' })).toBeVisible();

    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(2);
  });
});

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

describe('Skeleton', () => {
  it('draws a table of blocks, never lines, and announces its verb only after the delay', async () => {
    const { container } = render(
      <Skeleton variant="table" columns={4} rows={3} label="Loading prompts" />,
    );
    expect(container.firstElementChild).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelectorAll('[data-skeleton-block]')).toHaveLength(12);
    expect(screen.queryByRole('status')).toBeNull();
    expect(await screen.findByRole('status', { name: 'Loading prompts' })).toBeVisible();
    expect(screen.getAllByRole('status')).toHaveLength(1);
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

describe('Kbd', () => {
  it('renders a combination as one key cap per key', () => {
    render(<Kbd keys={['⌘', 'K']} />);
    expect([...document.querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['⌘', 'K']);
  });
});
