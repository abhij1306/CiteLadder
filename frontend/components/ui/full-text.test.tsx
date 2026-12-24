import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { emitResize } from '@/test/resize-observer';

import { FullText } from './full-text';

const layout = (scrollHeight: number) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
};

afterEach(() => vi.restoreAllMocks());

describe('FullText', () => {
  it('offers no toggle for text that already shows in full', () => {
    layout(200);
    render(<FullText more="Show full description">Short copy.</FullText>);
    expect(screen.getByText('Short copy.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens cut text below its toggle, so the toggle stays where it was pressed', async () => {
    layout(600);
    render(<FullText more="Show full description">Long copy.</FullText>);
    const toggle = screen.getByRole('button', { name: 'Show full description' });
    const text = screen.getByText('Long copy.');
    expect(toggle.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await userEvent.setup().click(toggle);
    expect(screen.getByRole('button', { name: 'Show less' })).toBe(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the focused toggle when open text, measured again as uncut, closes', async () => {
    layout(600);
    render(<FullText more="Show full description">Long copy.</FullText>);
    const user = userEvent.setup();
    const toggle = screen.getByRole('button', { name: 'Show full description' });
    await user.click(toggle);
    layout(200);
    act(() => emitResize(screen.getByText('Long copy.')));
    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Show full description' })).toBe(toggle);
    expect(toggle).toHaveFocus();
  });
});
