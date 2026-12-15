import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import { renderWithProviders } from '@/test/render';

import { ActionButton } from './actions';
import { PageEmptyOfferProvider } from './masthead-actions';
import { StateBlock } from './state-block';

const variant = (name: string) =>
  screen.getByRole('link', { name }).getAttribute('data-button-variant');

describe('ActionButton that navigates', () => {
  it("leads a page's empty state as the primary button with its icon, and is quiet anywhere else", () => {
    renderWithProviders(
      <PageEmptyOfferProvider>
        <ActionButton action="openAction" href="/actions/a1" />
        <StateBlock
          kind="empty"
          heading="No source data yet"
          action={<ActionButton action="addPrompts" href="/prompts" />}
        />
      </PageEmptyOfferProvider>,
    );

    expect([variant('Add prompts'), variant('Open Action')]).toEqual(['primary', 'quiet']);
    expect(screen.getByRole('link', { name: 'Add prompts' }).querySelector('svg')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Open Action' }).querySelector('svg')).toBeNull();
  });
});
