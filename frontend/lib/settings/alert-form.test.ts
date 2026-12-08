import { describe, expect, it } from 'vitest';

import type { AlertSettings } from '@citeladder/contracts/alerts';

import { alertForm, alertRequest, invalidThresholds } from './alert-form';

const SETTINGS: AlertSettings = {
  rules: [
    {
      kind: 'visibility_drop',
      enabled: true,
      threshold: 10,
      default_enabled: true,
      default_threshold: 10,
    },
    {
      kind: 'run_failed',
      enabled: false,
      threshold: null,
      default_enabled: true,
      default_threshold: null,
    },
  ],
  members: [
    { user_id: '00000000-0000-4000-8000-000000000001', email: 'a@acme.com', selected: true },
    { user_id: '00000000-0000-4000-8000-000000000002', email: 'b@acme.com', selected: false },
  ],
  slack: { webhook_set: true, selected: false },
};

describe('alert form', () => {
  it.each([
    ['12.5', [], 12.5],
    ['100', [], 100],
    ['101', ['visibility_drop'], null],
    ['-1', ['visibility_drop'], null],
    ['ten', ['visibility_drop'], null],
    ['', ['visibility_drop'], null],
  ])('reads threshold %j', (text, invalid, threshold) => {
    const saved = alertForm(SETTINGS);
    const form = {
      ...saved,
      rules: new Map(saved.rules).set('visibility_drop', { enabled: true, threshold: text }),
    };
    expect(invalidThresholds(SETTINGS, form)).toEqual(invalid);
    expect(alertRequest(SETTINGS, form)).toEqual({
      rules: [
        { kind: 'visibility_drop', enabled: true, threshold },
        { kind: 'run_failed', enabled: false, threshold: null },
      ],
      recipient_user_ids: ['00000000-0000-4000-8000-000000000001'],
      slack: false,
    });
  });
});
