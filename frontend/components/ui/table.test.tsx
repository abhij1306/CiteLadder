import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  Table,
  TableBody,
  TableCell,
  TableCellLines,
  TableRow,
  UrlText,
} from '@/components/ui/table';
import { TooltipProvider } from '@/components/ui/tooltip';

const LONG = 'Structured-data names match the visible title and h1 content of the page';

function renderCell() {
  render(
    <TooltipProvider>
      <Table>
        <TableBody>
          <TableRow>
            <TableCell>{LONG}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </TooltipProvider>,
  );
}

function layout({ scrollHeight }: { scrollHeight: number }) {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
}

afterEach(() => vi.restoreAllMocks());

describe('table cell text', () => {
  it('shows the full text in a tooltip when the cell cut it', async () => {
    layout({ scrollHeight: 60 });
    renderCell();

    await userEvent.hover(screen.getByText(LONG));

    expect(await screen.findByRole('tooltip')).toHaveTextContent(LONG);
  });

  it('keeps one tooltip open as the pointer moves down rows, and closes it on leave', async () => {
    layout({ scrollHeight: 60 });
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <button type="button">Outside</button>
        <Table>
          <TableBody>
            <TableRow>
              <TableCell>{LONG}</TableCell>
            </TableRow>
            <TableRow>
              <TableCell>Second row prompt that is also cut by the clamp</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </TooltipProvider>,
    );

    await user.hover(screen.getByText(LONG));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(LONG);

    const second = screen.getByText('Second row prompt that is also cut by the clamp');
    await user.hover(second);
    await user.pointer({ target: second, coords: { clientX: 100, clientY: 100 } });
    await user.pointer({ target: second, coords: { clientX: 120, clientY: 100 } });
    await waitFor(() =>
      expect(screen.getAllByRole('tooltip').map((tip) => tip.textContent)).toEqual([
        'Second row prompt that is also cut by the clamp',
      ]),
    );

    await user.hover(screen.getByRole('button', { name: 'Outside' }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
  });

  it('shows no tooltip when the text fits', async () => {
    layout({ scrollHeight: 40 });
    renderCell();

    await userEvent.hover(screen.getByText(LONG));

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});

describe('url text', () => {
  it('drops the own origin and cuts a long path at a word, keeping its end', () => {
    const { container } = render(
      <TooltipProvider>
        <UrlText
          url="https://harbor.test/blog/portland-coffee-roasters-2024-guide"
          origin="https://harbor.test"
        />
      </TooltipProvider>,
    );
    const parts = [...container.querySelectorAll('[data-url-text] > span')].map(
      (part) => part.textContent,
    );
    expect(parts).toEqual(['/blog/portland-', 'coffee-roasters-2024-guide']);
  });
});

describe('single-token cell text', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('splits an email at its @ and a long domain at a word for the phone middle cut, and leaves a sentence whole', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)',
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { container } = render(
      <TooltipProvider>
        <TableCellLines
          primary="lanternhillroasters-wholesale.example.com"
          secondary="priya.raman@harborandpine.example.com"
        />
        <TableCellLines primary={LONG} />
      </TooltipProvider>,
    );
    const cuts = [...container.querySelectorAll('[data-cut-middle]')].map((node) =>
      [...node.children].map((part) => part.textContent),
    );
    expect(cuts).toEqual([
      ['lanternhillroasters-', 'wholesale.example.com'],
      ['priya.raman', '@harborandpine.example.com'],
    ]);
    expect(screen.getByText(LONG).children).toHaveLength(0);
  });
});

describe('openable row', () => {
  it('opens once from its surface or its one keyboard stop, and not from its other controls', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onRemove = vi.fn();
    render(
      <Table>
        <TableBody>
          <TableRow onOpen={onOpen}>
            <TableCell>
              <button type="button" onClick={onOpen}>
                /pricing
              </button>
            </TableCell>
            <TableCell>12 visits</TableCell>
            <TableCell>
              <button type="button" onClick={onRemove}>
                Remove
              </button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );

    await user.tab();
    expect(screen.getByRole('button', { name: '/pricing' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('cell', { name: '12 visits' }));
    expect(onOpen).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});
