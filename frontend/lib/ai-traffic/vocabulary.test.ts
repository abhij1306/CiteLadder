import { describe, expect, it } from 'vite-plus/test';

import { verificationFailureLabel, words } from './vocabulary';

describe('words', () => {
  it.each([
    ['ai_training', 'AI training'],
    ['ai_user_fetch', 'AI user fetch'],
    ['search_engine', 'Search engine'],
    ['maintain', 'Maintain'],
  ])('reads %s as %s', (token, expected) => {
    expect(words(token)).toBe(expected);
  });
});

describe('verificationFailureLabel', () => {
  it.each([
    ['not_found', null, 'could not confirm this subscription'],
    ['not_found', '2026-10-01T00:00:00.000Z', 'does not exist or the reader cannot see it'],
    ['ack_deadline', null, 'under 60 seconds'],
  ])('explains %s for a source verified at %s', (failure, verified_at, expected) => {
    expect(verificationFailureLabel(failure, { verified_at })).toContain(expected);
  });
});
