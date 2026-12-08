import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vite-plus/test';

import { AllFiltersMenu } from '@/components/ui/filter-bar';
import { openFilterOptions } from '@/test/all-filters';

import { keywordFilters } from './search-intelligence-controls';

function Filters() {
  const [minVolume, setMinVolume] = useState('');
  const [intent, setIntent] = useState('');
  return (
    <>
      <AllFiltersMenu filters={keywordFilters({ minVolume, setMinVolume, intent, setIntent })} />
      <output>{`${minVolume}|${intent}`}</output>
    </>
  );
}

it('keeps only nonnegative whole minimum volumes', async () => {
  render(<Filters />);
  await openFilterOptions(userEvent.setup(), 'Min. search volume');
  const input = await screen.findByRole('spinbutton', { name: 'Minimum search volume' });
  fireEvent.change(input, { target: { value: '-1' } });
  fireEvent.change(input, { target: { value: '1.5' } });
  expect(input).toHaveValue(null);
  fireEvent.change(input, { target: { value: '10' } });
  expect(screen.getByText('10|')).toBeInTheDocument();
});
