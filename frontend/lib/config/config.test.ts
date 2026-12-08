// @vitest-environment node
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { getLogoDevPublishable } from './env';
import {
  DEFAULT_API_REQUEST_TIMEOUT_MS,
  DEFAULT_BOOTSTRAP_READ_TIMEOUT_MS,
  getApiRequestTimeoutMs,
  getBootstrapReadTimeoutMs,
} from './operational';

/**
 * `lib/config` is the frontend's config owner and had no tests.
 * These lock the rules the values have to satisfy — not the values themselves,
 * which are meant to be tuned. A test that just restates a number would fail on
 * every deliberate change and prove nothing; these fail only when a change
 * makes the configuration incoherent.
 */

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('env config', () => {
  it('treats an empty publishable token as absent', () => {
    process.env.NEXT_PUBLIC_LOGO_DEV_PUBLISHABLE = '';
    expect(getLogoDevPublishable()).toBeUndefined();
  });
});

describe('operational config', () => {
  it('falls back to the default timeout when the override is absent', () => {
    delete process.env.NEXT_PUBLIC_API_REQUEST_TIMEOUT_MS;
    expect(getApiRequestTimeoutMs()).toBe(DEFAULT_API_REQUEST_TIMEOUT_MS);
  });

  it('uses a valid positive override', () => {
    process.env.NEXT_PUBLIC_API_REQUEST_TIMEOUT_MS = '5000';
    expect(getApiRequestTimeoutMs()).toBe(5_000);
  });

  it('caps a valid override at the supported timer delay', () => {
    process.env.NEXT_PUBLIC_API_REQUEST_TIMEOUT_MS = '2147483648';
    expect(getApiRequestTimeoutMs()).toBe(2_147_483_647);
  });

  it.each(['0', '-1', 'soon', '', 'NaN', '8s', '1.5', '1e3', 'Infinity', '9007199254740992'])(
    'ignores the unusable override %j and keeps the default',
    (value) => {
      process.env.NEXT_PUBLIC_API_REQUEST_TIMEOUT_MS = value;
      expect(getApiRequestTimeoutMs()).toBe(DEFAULT_API_REQUEST_TIMEOUT_MS);
    },
  );

  it('keeps the bootstrap read bound under the ordinary request timeout', () => {
    delete process.env.NEXT_PUBLIC_API_REQUEST_TIMEOUT_MS;
    delete process.env.NEXT_PUBLIC_BOOTSTRAP_READ_TIMEOUT_MS;
    expect(getBootstrapReadTimeoutMs()).toBe(DEFAULT_BOOTSTRAP_READ_TIMEOUT_MS);
    expect(getBootstrapReadTimeoutMs()).toBeLessThan(getApiRequestTimeoutMs());
  });

  it('uses a valid positive bootstrap override', () => {
    process.env.NEXT_PUBLIC_BOOTSTRAP_READ_TIMEOUT_MS = '4000';
    expect(getBootstrapReadTimeoutMs()).toBe(4_000);
  });

  it.each(['0', '-1', 'soon', '', 'NaN', '8s', '1.5', '1e3'])(
    'ignores the unusable bootstrap override %j and keeps the default',
    (value) => {
      process.env.NEXT_PUBLIC_BOOTSTRAP_READ_TIMEOUT_MS = value;
      expect(getBootstrapReadTimeoutMs()).toBe(DEFAULT_BOOTSTRAP_READ_TIMEOUT_MS);
    },
  );
});
