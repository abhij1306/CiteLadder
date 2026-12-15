import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { brandInitials } from '@/lib/brand/initials';

import { BrandMark } from './brand-mark';

describe('BrandMark', () => {
  it('derives stable one- and two-word initials', () => {
    expect(brandInitials('Acme')).toBe('AC');
    expect(brandInitials('Acme Corporation')).toBe('AC');
    expect(brandInitials('')).toBe('?');
    expect(brandInitials('EY (Ernst & Young)')).toBe('EY');
    expect(brandInitials('PwC (PricewaterhouseCoopers)')).toBe('PW');
    expect(brandInitials('(((')).toBe('?');
    expect(brandInitials('\u{1D54F} Corp')).toBe('\u{1D54F}C');
  });

  it('renders the cached logo URL and falls back to the first letter after an image error', () => {
    const { container } = render(
      <BrandMark name="Acme Corporation" logoUrl="/api/v1/projects/acme/logo" />,
    );
    const image = container.querySelector('img');
    expect(image?.getAttribute('src')).toMatch(/\/api\/v1\/projects\/acme\/logo$/);

    fireEvent.error(image!);

    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('A');
  });

  it('renders nothing instead of the letter when initials are off and no logo loads', () => {
    const none = render(<BrandMark name="Rival" initials={false} />);
    expect(none.container.innerHTML).toBe('');
    const failed = render(<BrandMark name="Quiet" logoUrl="/quiet/logo" initials={false} />);
    fireEvent.error(failed.container.querySelector('img')!);
    expect(failed.container.innerHTML).toBe('');
  });

  it('shows the letter at once when a remounted mark meets a logo that already failed', () => {
    const first = render(<BrandMark name="Initech" logoUrl="/api/v1/projects/initech/logo" />);
    fireEvent.error(first.container.querySelector('img')!);
    first.unmount();

    const { container } = render(
      <BrandMark name="Initech" logoUrl="/api/v1/projects/initech/logo" />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('I');
  });

  it('tries a failed logo again once the retry window has passed', () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T10:00:00Z') });
    try {
      const first = render(<BrandMark name="Umbrella" logoUrl="/api/v1/projects/umbrella/logo" />);
      fireEvent.error(first.container.querySelector('img')!);
      first.unmount();
      vi.setSystemTime(new Date('2026-12-03T10:05:01Z'));

      const { container } = render(
        <BrandMark name="Umbrella" logoUrl="/api/v1/projects/umbrella/logo" />,
      );
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        '/api/v1/projects/umbrella/logo',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the letter immediately when no cache entry exists', () => {
    const { container } = render(<BrandMark name="Globex" logoUrl={null} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('G');
  });

  it('keeps a whole code point as the letter', () => {
    const { container } = render(<BrandMark name={'\u{1D54F} Corp'} />);
    expect(container.textContent).toBe('\u{1D54F}');
  });

  describe('with a Logo.dev token configured', () => {
    async function renderWithToken(ui: (mod: typeof import('./brand-mark')) => React.ReactElement) {
      process.env.NEXT_PUBLIC_LOGO_DEV_PUBLISHABLE = 'pk_test';
      vi.resetModules();
      const mod = await import('./brand-mark');
      return render(ui(mod));
    }

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_LOGO_DEV_PUBLISHABLE;
      vi.resetModules();
    });

    it('falls back to the CDN when the cached asset fails, then to the letter', async () => {
      const { container } = await renderWithToken(({ BrandMark: Mark }) => (
        <Mark
          name="Acme Corporation"
          logoUrl="/api/v1/projects/acme/logo"
          websiteUrl="https://www.acme.com/store"
        />
      ));

      const cached = container.querySelector('img');
      expect(cached?.getAttribute('src')).toMatch(/\/api\/v1\/projects\/acme\/logo$/);

      fireEvent.error(cached!);

      const remote = container.querySelector('img');
      const src = remote?.getAttribute('src') ?? '';
      expect(src).toContain('https://img.logo.dev/www.acme.com?');
      expect(src).toContain('fallback=404');

      fireEvent.error(remote!);

      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toBe('A');
    });

    it('uses the CDN directly when there is no cached asset', async () => {
      const { container } = await renderWithToken(({ BrandMark: Mark }) => (
        <Mark name="Acme" logoUrl={null} websiteUrl="https://www.acme-outdoor.example" />
      ));
      expect(container.querySelector('img')?.getAttribute('src')).toContain(
        'https://img.logo.dev/www.acme-outdoor.example?',
      );
    });

    it('shows the letter when the website URL cannot yield a domain', async () => {
      const { container } = await renderWithToken(({ BrandMark: Mark }) => (
        <Mark name="No Site" logoUrl={null} websiteUrl="not a url" />
      ));
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toBe('N');
    });
  });
});
