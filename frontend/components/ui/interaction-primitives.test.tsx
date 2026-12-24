import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vite-plus/test';

import { Button } from './button';
import { Checkbox } from './checkbox';
import { ChipInput, type ChipItem } from './chip-input';
import { FilePicker } from './file-picker';
import { RadioGroup } from './radio-group';
import { SearchField } from './search-field';
import { SegmentedAction } from './segmented-action';
import { SegmentedControl, TabPanel, TabRow, Tabs, TabsRoot } from './tabs';

describe('authenticated interaction primitives', () => {
  it('swallows clicks, keys and form submits while pending and keeps keyboard focus', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    function SaveForm() {
      const [pending, setPending] = useState(false);
      return (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
            setPending(true);
          }}
        >
          <input aria-label="Name" />
          <Button type="submit" pending={pending} pendingLabel="Saving">
            Save
          </Button>
        </form>
      );
    }
    render(<SaveForm />);
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    await user.keyboard('{Enter}');
    expect(save).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(save);
    await user.click(screen.getByRole('textbox', { name: 'Name' }));
    await user.keyboard('{Enter}');
    await user.tab();
    expect([submit.mock.calls.length, document.activeElement]).toEqual([1, save]);
    expect([save, save.getAttribute('aria-busy')]).toEqual([
      screen.getByRole('button', { name: 'Saving' }),
      'true',
    ]);
  });

  it('clears a controlled SearchField without replacing its owner', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState('orphan');
      return <SearchField value={value} onValueChange={setValue} aria-label="Find issues" />;
    }
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('searchbox', { name: 'Find issues' })).toHaveValue('');
  });

  it('prevents the clear control from changing a disabled SearchField', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <SearchField
        disabled
        value="orphan"
        onValueChange={onValueChange}
        aria-label="Find issues"
      />,
    );

    const clear = screen.getByRole('button', { name: 'Clear search' });
    expect(clear).toBeDisabled();
    await user.click(clear);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('uses Radix keyboard selection and panel wiring for Tabs, scrolling the strip to the selected tab', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState<'one' | 'two'>('one');
      return (
        <Tabs
          value={value}
          onValueChange={setValue}
          ariaLabel="Views"
          items={[
            { value: 'one', label: 'One' },
            { value: 'two', label: 'Two' },
          ]}
        >
          <TabPanel value="one">First panel</TabPanel>
          <TabPanel value="two">Second panel</TabPanel>
        </Tabs>
      );
    }
    render(<Harness />);
    const list = screen.getByRole('tablist');
    const two = screen.getByRole('tab', { name: 'Two' });
    Object.defineProperty(list, 'clientWidth', { value: 100 });
    Object.defineProperty(list, 'scrollLeft', { value: 0, writable: true });
    Object.defineProperty(two, 'offsetLeft', { value: 300 });
    Object.defineProperty(two, 'offsetWidth', { value: 60 });
    screen.getByRole('tab', { name: 'One' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(two).toHaveAttribute('data-state', 'active');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Second panel');
    expect(list.scrollLeft).toBe(280);
    await user.keyboard('{ArrowLeft}');
    expect(list.scrollLeft).toBe(0);
  });

  it('scrolls a segmented strip to its trailing segment when that one is selected', () => {
    const strip = (value: 'week' | '') => (
      <SegmentedControl
        ariaLabel="Period"
        value={value}
        onChange={() => {}}
        options={[{ value: 'week', label: 'Last 7 days' }]}
        trailing={<SegmentedAction label="Custom" labels={[]} selected={value === ''} />}
      />
    );
    const { rerender } = render(strip('week'));
    const list = screen.getByRole('radiogroup', { name: 'Period' }).parentElement!;
    const custom = screen.getByRole('button', { name: 'Custom' });
    Object.defineProperty(list, 'clientWidth', { value: 100 });
    Object.defineProperty(list, 'scrollLeft', { value: 0, writable: true });
    Object.defineProperty(custom, 'offsetLeft', { value: 300 });
    Object.defineProperty(custom, 'offsetWidth', { value: 60 });
    rerender(strip(''));
    expect(list.scrollLeft).toBe(280);
  });

  it('glides the line-tab underline to the selected tab and hides it when the tab has no width', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState<'one' | 'two'>('one');
      return (
        <TabsRoot value={value} onValueChange={setValue}>
          <TabRow
            ariaLabel="Views"
            items={[
              { value: 'one', label: 'One' },
              { value: 'two', label: 'Two' },
            ]}
          />
        </TabsRoot>
      );
    }
    const { container } = render(<Harness />);
    const list = screen.getByRole('tablist');
    const glider = container.querySelector<HTMLElement>('[data-tab-glider]');
    expect(list).not.toHaveAttribute('data-tab-glide');
    const two = screen.getByRole('tab', { name: 'Two' });
    two.getBoundingClientRect = () => DOMRect.fromRect({ x: 80.4, y: 0, width: 60.6, height: 40 });
    await user.click(two);
    expect(list).toHaveAttribute('data-tab-glide');
    expect(glider?.style.translate).toBe('80.4px');
    expect(glider?.style.width).toBe('60.6px');
    await user.click(screen.getByRole('tab', { name: 'One' }));
    expect(list).not.toHaveAttribute('data-tab-glide');
  });

  it('scrolls the page on PageDown from a tab and keeps the selection', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const page = document.scrollingElement ?? document.documentElement;
    Object.defineProperty(page, 'clientHeight', { value: 1000, configurable: true });
    const scrollBy = vi.fn();
    page.scrollBy = scrollBy;
    render(
      <Tabs
        value="one"
        onValueChange={onValueChange}
        ariaLabel="Views"
        items={[
          { value: 'one', label: 'One' },
          { value: 'two', label: 'Two' },
          { value: 'three', label: 'Three' },
        ]}
      />,
    );
    const one = screen.getByRole('tab', { name: 'One' });
    one.focus();
    await user.keyboard('{PageDown}');
    await user.keyboard('{PageUp}');
    expect(onValueChange).not.toHaveBeenCalled();
    expect(one).toHaveFocus();
    expect(one).toHaveAttribute('data-state', 'active');
    expect(scrollBy.mock.calls).toEqual([[{ top: 900 }], [{ top: -900 }]]);
  });

  it('rejects a checkbox without visible or programmatic labeling', () => {
    expect(() =>
      render(<Checkbox checked={false} onCheckedChange={() => {}} label={null as never} />),
    ).toThrow('Checkbox requires a visible label or aria-label.');
  });

  it('moves and selects radios with the arrow keys', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState<'one' | 'two'>('one');
      return (
        <RadioGroup
          value={value}
          onValueChange={setValue}
          ariaLabel="Choice"
          options={[
            { value: 'one', label: 'One', description: 'The first plan' },
            { value: 'two', label: 'Two', description: 'The second plan' },
          ]}
        />
      );
    }
    render(<Harness />);
    expect(screen.getByText('The second plan')).toBeInTheDocument();
    screen.getByRole('radio', { name: /One/ }).focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: /Two/ })).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.getByRole('radio', { name: /Two/ })).toBeChecked();
  });

  it('clears a SearchField on Escape', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState('');
      return <SearchField value={value} onValueChange={setValue} aria-label="Search" />;
    }
    render(<Harness />);
    const field = screen.getByRole('searchbox', { name: 'Search' });
    await user.type(field, 'crawl');
    expect(field).toHaveValue('crawl');
    await user.keyboard('{Escape}');
    expect(field).toHaveValue('');
  });

  it('adds chips on Enter, ignores a duplicate and removes the last on Backspace', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [items, setItems] = useState<ChipItem[]>([{ value: 'Running shoes' }]);
      return <ChipInput label="Topics" items={items} onChange={setItems} max={5} />;
    }
    render(<Harness />);
    expect(screen.getByRole('group', { name: 'Topics' })).toBeInTheDocument();
    const field = screen.getByRole('textbox', { name: 'Add to Topics' });

    await user.type(field, 'Trail shoes, waterproof{Enter}');
    await user.type(field, 'running shoes{Enter}');
    expect(screen.getByText('Trail shoes, waterproof')).toBeInTheDocument();
    expect(screen.getAllByText(/running shoes/i)).toHaveLength(1);
    expect(screen.getByText('2/5')).toBeInTheDocument();
    expect(field).toHaveValue('running shoes');

    await user.clear(field);
    await user.keyboard('{Backspace}');
    expect(screen.queryByText('Trail shoes, waterproof')).not.toBeInTheDocument();
    expect(screen.getByText('Running shoes')).toBeInTheDocument();
  });

  it('resets the CSV field after forwarding its selected file', () => {
    const onSelect = vi.fn();
    render(<FilePicker label="CSV file" accept=".csv" fileName={null} onSelect={onSelect} />);
    const input = screen.getByLabelText('CSV file');
    const file = new File(['text'], 'prompts.csv', { type: 'text/csv' });

    fireEvent.change(input, { target: { files: [file] } });

    expect(onSelect).toHaveBeenCalledWith(file);
    expect(input).toHaveValue('');
  });
});
