import { screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vite-plus/test';

import { LocationProbe, renderWithProviders } from '@/test/render';

import { useOAuthReturn } from './use-oauth-return';

function Probe({ onConnected }: Readonly<{ onConnected: () => void }>) {
  const result = useOAuthReturn(onConnected);
  return (
    <>
      <div data-testid="connected">{result.connected}</div>
      <LocationProbe />
    </>
  );
}

it('refreshes once for a connected return and clears only the callback params', async () => {
  const onConnected = vi.fn();
  renderWithProviders(<Probe onConnected={onConnected} />, {
    initialEntries: ['/settings?tab=integrations&connected=gsc&connector=gsc&error=x'],
  });
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=integrations'),
  );
  expect(screen.getByTestId('connected').textContent).toBe('gsc');
  expect(onConnected).toHaveBeenCalledTimes(1);
});
