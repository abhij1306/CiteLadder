import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  IcpAudience,
  IcpCategory,
  hasConfirmedIcp,
} from '@/components/onboarding/icp-confirmation';

function IcpConfirmation(props: Parameters<typeof IcpCategory>[0]) {
  return (
    <>
      <IcpCategory {...props} />
      <IcpAudience {...props} />
    </>
  );
}
import type { DiscoveryProfile } from '@/lib/api/brand-discoveries';

function profile(overrides: Partial<DiscoveryProfile> = {}): DiscoveryProfile {
  return {
    description: 'A commerce platform',
    positioning: 'Reliable product data',
    products_services: ['Product feeds'],
    target_audience: 'Retailers',
    industry: 'Commerce software',
    business_type: 'b2b',
    price_tier: 'premium',
    field_confidence: {},
    category: 'product feed management platform',
    category_options: [],
    category_aliases: ['feed management software'],
    category_terms: ['product feed management', 'marketplace integrations'],
    jobs_to_be_done: ['sell on marketplaces'],
    sector: 'Software',
    business_model: 'b2b_saas',
    secondary_business_models: [],
    market_scope: 'global',
    buyer_register: 'research_comparative',
    buyer_roles: [],
    service_areas: [],
    knowledge_strength: 'strong',
    ...overrides,
  };
}

describe('hasConfirmedIcp', () => {
  it('gates only on what the screen actually shows', () => {
    expect(hasConfirmedIcp(profile())).toBe(true);
    expect(hasConfirmedIcp(profile({ positioning: '', target_audience: '' }))).toBe(true);
    expect(hasConfirmedIcp(profile({ category: '   ' }))).toBe(false);
    expect(hasConfirmedIcp(null)).toBe(false);
  });
});

describe('IcpConfirmation', () => {
  it('asks three questions, all answerable by clicking', () => {
    render(<IcpConfirmation profile={profile()} onChange={vi.fn()} />);

    expect(screen.getByRole('group', { name: 'What you sell' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Who buys it' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Where they buy it' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/positioning/i)).toBeNull();
    expect(screen.queryByLabelText(/description/i)).toBeNull();
  });

  it('caps the category choices so the screen stays short', () => {
    render(
      <IcpConfirmation
        profile={profile({
          category_options: ['one', 'two', 'three', 'four'],
          category_aliases: ['five'],
        })}
        onChange={vi.fn()}
      />,
    );

    for (const name of ['Product feed management platform', 'One', 'Two']) {
      expect(screen.getByRole('radio', { name })).toBeVisible();
    }
    expect(screen.queryByRole('radio', { name: 'Three' })).toBeNull();
  });

  it('never shows a discovered category as the raw stored token', () => {
    const onChange = vi.fn();
    render(
      <IcpConfirmation
        profile={profile({
          category: 'brand_audit_services',
          category_options: ['marketing_consulting'],
          category_aliases: [],
        })}
        onChange={onChange}
      />,
    );

    expect(screen.queryByRole('radio', { name: /brand_audit_services/ })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Brand audit services' })).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Marketing consulting' })).toBeVisible();
  });

  it('stores the discovered token, not the label it displays', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <IcpConfirmation
        profile={profile({
          category: 'brand_audit_services',
          category_options: ['marketing_consulting'],
          category_aliases: [],
        })}
        onChange={onChange}
      />,
    );

    await user.click(screen.getByRole('radio', { name: 'Marketing consulting' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'marketing_consulting' }),
    );
  });

  it('offers one regional choice and keeps every choice on screen after selection', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<IcpConfirmation profile={profile()} onChange={onChange} />);

    expect(screen.queryByRole('radio', { name: 'City by city' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Across a region' })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: 'Regional' }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ market_scope: 'regional' }));
    rerender(<IcpConfirmation profile={profile({ market_scope: 'local' })} onChange={onChange} />);

    expect(screen.getByRole('radio', { name: 'Locally' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Regional' })).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Worldwide' })).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Businesses' })).toBeVisible();
    expect(screen.getByText('What you sell')).toBeVisible();
  });

  it('stores a typed category in place of the suggestion', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<IcpConfirmation profile={profile()} onChange={onChange} />);

    const field = screen.getByLabelText(/describe what you sell/i);
    expect(field).toHaveValue('');
    await userEvent.type(field, 'x');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'x' }));

    rerender(<IcpConfirmation profile={profile({ category: 'x' })} onChange={onChange} />);
    expect(screen.getByLabelText(/describe what you sell/i)).toHaveValue('x');
    expect(
      screen.getByRole('radio', { name: 'Product feed management platform' }),
    ).not.toBeChecked();
  });

  it('keeps a typed answer that passes through a suggestion', async () => {
    function Harness() {
      const [value, setValue] = useState(profile({ category_aliases: [] }));
      return <IcpConfirmation profile={value} onChange={setValue} />;
    }
    render(<Harness />);

    await userEvent.type(
      screen.getByLabelText(/describe what you sell/i),
      'product feed management platform for retailers',
    );

    expect(screen.getByLabelText(/describe what you sell/i)).toHaveValue(
      'product feed management platform for retailers',
    );
    await userEvent.click(screen.getByRole('radio', { name: 'Product feed management platform' }));
    expect(screen.getByLabelText(/describe what you sell/i)).toHaveValue('');
  });

  it('switches category with one click', async () => {
    const onChange = vi.fn();
    render(
      <IcpConfirmation
        profile={profile({ category_options: ['marketplace syndication software'] })}
        onChange={onChange}
      />,
    );

    await userEvent.click(screen.getByRole('radio', { name: /marketplace syndication software/i }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'marketplace syndication software' }),
    );
  });
});
