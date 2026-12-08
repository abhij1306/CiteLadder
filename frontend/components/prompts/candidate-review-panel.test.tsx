import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vite-plus/test';

import { CandidateReviewPanel } from './candidate-review';

const review: ComponentProps<typeof CandidateReviewPanel>['review'] = {
  candidates: [],
  retry: vi.fn(),
  accept: vi.fn(),
  reject: vi.fn(),
  isReviewing: false,
  isLoading: false,
  loadError: undefined,
  error: undefined,
  notice: null,
  clearNotice: vi.fn(),
};

const selection = { isPicked: () => false, toggle: vi.fn(), setAll: vi.fn(), selected: [] };

it('offers retry rather than showing an empty batch when the read fails', async () => {
  render(
    <CandidateReviewPanel
      review={{ ...review, loadError: 'Connection lost' }}
      topics={[]}
      selection={selection}
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Connection lost');
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
  expect(review.retry).toHaveBeenCalledOnce();
});
