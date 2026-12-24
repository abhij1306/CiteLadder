import type { AnalyticsConnection, IntegrationProvider } from '@/lib/api/integrations';

export type GrantFamily = 'google' | 'microsoft';

export type GrantModel = {
  family: GrantFamily;
  status: AnalyticsConnection['grant_status'];
  connections: [AnalyticsConnection, ...AnalyticsConnection[]];
};

export const GRANT_FAMILY: Record<IntegrationProvider, GrantFamily> = {
  gsc: 'google',
  ga4: 'google',
  bing: 'microsoft',
  merchant_center: 'google',
};

export const PROVIDER_META: Record<
  IntegrationProvider,
  { label: string; noun: string; nouns: string; console: string }
> = {
  gsc: {
    label: 'Google Search Console',
    noun: 'Search Console property',
    nouns: 'Search Console properties',
    console: 'Search Console',
  },
  ga4: {
    label: 'Google Analytics 4',
    noun: 'Analytics property',
    nouns: 'Analytics properties',
    console: 'Google Analytics',
  },
  bing: {
    label: 'Bing Webmaster Tools',
    noun: 'Bing site',
    nouns: 'Bing sites',
    console: 'Bing Webmaster Tools',
  },
  merchant_center: {
    label: 'Google Merchant Center',
    noun: 'Merchant Center account',
    nouns: 'Merchant Center accounts',
    console: 'Merchant Center',
  },
};

const OWN_CONSENT: ReadonlySet<IntegrationProvider> = new Set(['merchant_center']);

export function consentProvider(provider: IntegrationProvider): IntegrationProvider {
  return OWN_CONSENT.has(provider) ? provider : FAMILY_META[GRANT_FAMILY[provider]].connectProvider;
}

export function connectLabel(provider: IntegrationProvider): string | undefined {
  return OWN_CONSENT.has(provider) ? `Connect ${PROVIDER_META[provider].console}` : undefined;
}

export function isIntegrationProvider(value: string | null): value is IntegrationProvider {
  return value !== null && Object.hasOwn(PROVIDER_META, value);
}

export function joinProviderLabels(providers: readonly IntegrationProvider[]): string {
  return providers.map((provider) => PROVIDER_META[provider].label).join(' and ');
}

export function isGrantGone(status: AnalyticsConnection['grant_status']): boolean {
  return status === 'revoked' || status === 'pending_revocation';
}

export const FAMILY_META: Record<
  GrantFamily,
  {
    title: string;
    product: string;
    connectProvider: IntegrationProvider;
  }
> = {
  google: {
    title: 'Google',
    product: 'Google',
    connectProvider: 'gsc',
  },
  microsoft: {
    title: 'Bing',
    product: 'Bing Webmaster Tools',
    connectProvider: 'bing',
  },
};
