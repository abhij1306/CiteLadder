import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vite-plus/test';

import { makePrompt } from '@/test/fixtures/prompts';
import { renderWithProviders } from '@/test/render';
import { PromptFormDialog } from './prompt-form-dialog';

it('saves on Enter, but not again while the first save is still running', async () => {
  const onSubmit = vi.fn();
  const form = (isSaving: boolean) => (
    <PromptFormDialog
      open
      onOpenChange={vi.fn()}
      prompt={makePrompt({ text: 'Best trail shoe?' })}
      topics={[]}
      defaultTopicId={null}
      limits={{ persona_max_chars: 120 }}
      onSubmit={onSubmit}
      isSaving={isSaving}
    />
  );
  const user = userEvent.setup();
  const { rerender } = renderWithProviders(form(true));
  await user.type(screen.getByRole('textbox', { name: 'Persona' }), 'Runner{Enter}');
  rerender(form(false));
  await user.type(screen.getByRole('textbox', { name: 'Persona' }), 's{Enter}');
  await waitFor(() => expect(onSubmit).toHaveBeenCalled());
  expect(onSubmit).toHaveBeenCalledTimes(1);
});
