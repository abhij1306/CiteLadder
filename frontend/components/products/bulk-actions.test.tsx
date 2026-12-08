import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vite-plus/test';

import { renderWithProviders } from '@/test/render';

import { BulkActions } from './bulk-actions';

describe('BulkActions', () => {
  it('refuses a selection over the per-request limit and says why', () => {
    const onDiscover = vi.fn();
    renderWithProviders(
      <BulkActions
        count={11}
        pending={false}
        error={null}
        onDiscover={onDiscover}
        onClear={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Find competitors' })).toBeDisabled();
    expect(screen.getByText('Up to 10 products at a time')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Clear selection' })).toBeEnabled();
  });
});
