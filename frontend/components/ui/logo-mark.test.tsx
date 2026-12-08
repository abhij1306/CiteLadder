import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import { LogoMark } from './logo-mark';

describe('LogoMark', () => {
  it('is hidden from assistive technology unless it is named', () => {
    const { rerender } = render(<LogoMark />);
    expect(screen.queryByRole('img')).toBeNull();

    rerender(<LogoMark alt="CiteLadder" />);
    expect(screen.getByRole('img', { name: 'CiteLadder' })).toBeInTheDocument();
  });
});
