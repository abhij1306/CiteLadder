import { describe, expect, it } from 'vite-plus/test';

import { textRoleClass } from './text-role';

describe('textRoleClass', () => {
  it('pairs a role with its own ink, and a tone replaces that ink', () => {
    expect(textRoleClass('caption')).toBe('text-caption font-sans text-ink-2');
    expect(textRoleClass('caption', 'warning')).toBe('text-caption font-sans text-warning');
  });
});
