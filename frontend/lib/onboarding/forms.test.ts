import { describe, expect, it } from 'vite-plus/test';

import { ApiError } from '@/lib/api/errors';

import {
  addCompetitor,
  brandStepSchema,
  editCompetitor,
  normalizeWebsiteUrl,
  onboardingErrorMessage,
  toggleCompetitor,
  type BrandStepValues,
  type ReviewCompetitor,
} from './forms';

const brand: BrandStepValues = {
  brand_name: '  Acme  ',
  website_url: 'acme.com',
  primary_market: 'US',
  language_code: 'en',
  industry: 'Analytics',
  subindustry: '',
};

describe('normalizeWebsiteUrl', () => {
  it('adds a scheme to a bare host', () => {
    expect(normalizeWebsiteUrl('acme.com')).toBe('https://acme.com');
  });

  it('leaves an explicit scheme alone, including http', () => {
    expect(normalizeWebsiteUrl('https://acme.com')).toBe('https://acme.com');
    expect(normalizeWebsiteUrl('http://acme.com')).toBe('http://acme.com');
  });

  it('is empty for empty input rather than producing "https://"', () => {
    expect(normalizeWebsiteUrl('   ')).toBe('');
  });
});

describe('brandStepSchema', () => {
  it('accepts a bare host and a full URL', () => {
    expect(brandStepSchema.safeParse({ ...brand, website_url: 'acme.com' }).success).toBe(true);
    expect(brandStepSchema.safeParse({ ...brand, website_url: 'https://acme.com' }).success).toBe(
      true,
    );
  });

  it('rejects a website with no dot', () => {
    expect(brandStepSchema.safeParse({ ...brand, website_url: 'acme' }).success).toBe(false);
  });

  it('rejects non-HTTP website schemes', () => {
    expect(brandStepSchema.safeParse({ ...brand, website_url: 'ftp://acme.com' }).success).toBe(
      false,
    );
    expect(brandStepSchema.safeParse({ ...brand, website_url: 'file://acme.com' }).success).toBe(
      false,
    );
  });

  it('requires a brand name', () => {
    expect(brandStepSchema.safeParse({ ...brand, brand_name: '   ' }).success).toBe(false);
  });
});

describe('onboardingErrorMessage', () => {
  it('does not expose technical backend detail', () => {
    expect(
      onboardingErrorMessage(
        new Error('At least 3 evidence-supported topics are required, but 0 were found'),
      ),
    ).toBe('We couldn’t finish this setup step just now. Try again.');
  });

  it('falls back for non-errors', () => {
    expect(onboardingErrorMessage(null)).toMatch(/finish this setup step/i);
  });

  it('treats a client timeout as still working, not as a failure', () => {
    const timeout = new ApiError({
      message: 'Request timed out',
      status: 0,
      body: '',
      code: 'request_timeout',
      retryable: true,
    });
    expect(onboardingErrorMessage(timeout)).toMatch(/still working/i);
    expect(onboardingErrorMessage(timeout)).not.toMatch(/couldn’t finish/i);
  });
});

describe('competitor review reducers', () => {
  const rival = (id: string, selected: boolean): ReviewCompetitor => ({
    id,
    name: id,
    aliases: [],
    domains: [`${id}.com`, `old-${id}.com`],
    selected,
  });
  const items = [rival('a', true), rival('b', false)];

  it('selects a competitor only while the maximum leaves room, and always deselects', () => {
    const picks = (next: ReviewCompetitor[]) => next.map((item) => item.selected);
    expect([
      picks(toggleCompetitor(items, { index: 1, maximum: 1 })),
      picks(toggleCompetitor(items, { index: 1, maximum: 2 })),
      picks(toggleCompetitor(items, { index: 0, maximum: 1 })),
    ]).toEqual([
      [true, false],
      [true, true],
      [false, false],
    ]);
  });

  it('puts the edited domain first without repeating it', () => {
    expect(editCompetitor(items, { index: 0, name: 'Acme', domain: 'old-a.com' })[0]).toEqual({
      ...items[0],
      name: 'Acme',
      domains: ['old-a.com'],
    });
  });

  it('adds a selected blank competitor only below the maximum', () => {
    expect(addCompetitor(items, 1)).toBe(items);
    expect(addCompetitor(items, 2).slice(2)).toEqual([
      expect.objectContaining({ name: '', domains: [], selected: true }),
    ]);
  });
});
