import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import { TextLink } from './text-link';

describe('TextLink site variant', () => {
  it('opens a website page in a new tab without the external glyph note', () => {
    render(
      <TextLink variant="site" newTab text="inherit" href="https://citeladder.com/terms">
        Terms
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: 'Terms' });
    expect(link).toHaveAttribute('href', 'https://citeladder.com/terms');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it('keeps a same-tab website link in the tab', () => {
    render(
      <TextLink variant="site" text="inherit" href="https://citeladder.com/contact">
        Book a demo
      </TextLink>,
    );
    const link = screen.getByRole('link', { name: 'Book a demo' });
    expect(link).toHaveAttribute('href', 'https://citeladder.com/contact');
    expect(link).not.toHaveAttribute('target');
    expect(link).not.toHaveAttribute('rel');
  });
});
