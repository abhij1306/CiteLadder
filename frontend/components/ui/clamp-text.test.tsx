import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { ClampText, UrlCutParts } from './clamp-text';

function viewport(phone: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone && query === '(max-width: 767px)',
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('ClampText', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps one-token text as one text node above the phone breakpoint', () => {
    viewport(false);
    render(<ClampText>alex@example.test</ClampText>);
    const text = screen.getByText('alex@example.test');
    expect(text.childNodes).toHaveLength(1);
    expect(text).not.toHaveAttribute('data-cut-middle');
  });

  it('splits an address, a host and a root path into head and tail on a phone', () => {
    viewport(true);
    const { container } = render(
      <>
        <ClampText>alex@example.test</ClampText>
        <ClampText>/portland-coffee-roasters-wholesale-guide-for-cafes</ClampText>
      </>,
    );
    const [email, path] = [...container.querySelectorAll('[data-cut-middle]')];
    expect([...(email?.children ?? [])].map((part) => part.textContent)).toEqual([
      'alex',
      '@example.test',
    ]);
    expect(path?.children).toHaveLength(2);
    expect(path?.textContent).toBe('/portland-coffee-roasters-wholesale-guide-for-cafes');
  });

  it.each([
    {
      text: 'news.example.test/guides/coffee/best-espresso-beans',
      parts: ['news.example.test', '/guides/coffee', '/best-espresso-beans'],
    },
    {
      text: 'example.test/@author/espresso',
      parts: ['example.test', '/@author', '/espresso'],
    },
    { text: 'example.test/guides', parts: ['example.test', '/guides'] },
  ])('keeps the host of $text apart from its path on a phone', ({ text, parts }) => {
    viewport(true);
    const { container } = render(<ClampText>{text}</ClampText>);
    const shown = container.querySelector('[data-cut-middle]');
    expect([...(shown?.children ?? [])].map((part) => part.textContent)).toEqual(parts);
  });
});

function layout(room: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return (this.textContent ?? '').length * 10;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.textContent === 'Collapsed'
      ? 0
      : Math.min((this.textContent ?? '').length * 10, room);
  });
}

describe('cut text', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('takes focus only while the cut text has width', () => {
    viewport(false);
    layout(40);
    render(
      <>
        <ClampText>Collapsed</ClampText>
        <ClampText>Visibly cut</ClampText>
      </>,
    );
    expect(screen.getByText('Collapsed')).not.toHaveAttribute('tabindex');
    expect(screen.getByText('Visibly cut')).toHaveAttribute('tabindex', '0');
  });

  it.each([
    { room: 1000, parts: ['/blog/how-we-roast-ethiopian-', 'coffee-for-espresso'] },
    { room: 120, parts: ['/blog/how-we-roast-ethiopian-coffee-for-espresso'] },
    {
      room: 285,
      text: '/products/ethiopia-yirgacheffe-kochere',
      parts: ['/products/', 'ethiopia-yirgacheffe-kochere'],
    },
  ])('cuts a URL once at $room px', ({ room, parts, text }) => {
    layout(room);
    const { container } = render(
      <span className="flex">
        <UrlCutParts text={text ?? '/blog/how-we-roast-ethiopian-coffee-for-espresso'} />
      </span>,
    );
    const frame = container.firstElementChild;
    expect([...(frame?.children ?? [])].map((part) => part.textContent)).toEqual(parts);
  });
});
