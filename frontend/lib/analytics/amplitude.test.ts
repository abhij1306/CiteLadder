import { describe, expect, it } from 'vitest';

import { stripUrlDetails } from './amplitude';

describe('stripUrlDetails', () => {
  it('drops the query and fragment from URL properties and keeps other values', async () => {
    const event = await stripUrlDetails.execute?.({
      event_type: '[Amplitude] Page Viewed',
      event_properties: {
        '[Amplitude] Page URL': 'https://app.citeladder.com/reset-password#token=secret',
        '[Amplitude] Page Location': 'https://app.citeladder.com/register?email=a%40b.com',
        '[Amplitude] Page Path': '/register',
        '[Amplitude] Page Counter': 2,
      },
    });
    expect(event?.event_properties).toEqual({
      '[Amplitude] Page URL': 'https://app.citeladder.com/reset-password',
      '[Amplitude] Page Location': 'https://app.citeladder.com/register',
      '[Amplitude] Page Path': '/register',
      '[Amplitude] Page Counter': 2,
    });
  });
});
