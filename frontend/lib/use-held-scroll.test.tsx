import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it } from 'vite-plus/test';

import { useHeldScroll } from '@/lib/use-held-scroll';
import { emitResize } from '@/test/resize-observer';

function Page() {
  const scroller = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  useHeldScroll(scroller, page);
  return (
    <div ref={scroller} data-testid="scroller">
      <div ref={page}>
        <div data-page-body="">
          <div data-testid="table">
            <button type="button">Metal wallets</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function openPage() {
  render(<Page />);
  const scroller = screen.getByTestId('scroller');
  const row = screen.getByRole('button', { name: 'Metal wallets' });
  const page = { rowTop: 1600 };
  scroller.scrollTop = 1300;
  row.getBoundingClientRect = () => new DOMRect(0, page.rowTop - scroller.scrollTop, 100, 40);
  const rowMoves = (rowTop: number) => {
    page.rowTop = rowTop;
    act(() => emitResize(screen.getByTestId('table')));
  };
  return { scroller, row, rowMoves };
}

describe('useHeldScroll', () => {
  it.each([
    { change: 'gets shorter', rowTop: 1200, scrollTop: 900 },
    { change: 'gets longer', rowTop: 1900, scrollTop: 1300 },
  ])('when the page above a pressed row $change', ({ rowTop, scrollTop }) => {
    const { scroller, row, rowMoves } = openPage();
    fireEvent.pointerDown(row);
    rowMoves(rowTop);
    expect(scroller.scrollTop).toBe(scrollTop);
  });

  it('leaves a page alone that has scrolled since the press', () => {
    const { scroller, row, rowMoves } = openPage();
    fireEvent.pointerDown(row);
    scroller.scrollTop = 1000;
    rowMoves(1200);
    expect(scroller.scrollTop).toBe(1000);
  });
});
