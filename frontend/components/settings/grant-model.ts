import { BarChart3, Globe, Search, ShoppingBag, type IconGlyph } from '@/lib/icons';
import type { AnalyticsConnection, IntegrationProvider } from '@/lib/api/integrations';

export type GrantFamily = 'google' | 'microsoft';

export type GrantModel = {
  grantId: string;
  family: GrantFamily;
  status: AnalyticsConnection['grant_status'];
  scopes: string[];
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
  { label: string; noun: string; console: string; Icon: IconGlyph }
> = {
  gsc: {
    label: 'Google Search Console',
    noun: 'Search Console property',
    console: 'Search Console',
    Icon: Search,
  },
  ga4: {
    label: 'Google Analytics 4',
    noun: 'Analytics property',
    console: 'Google Analytics',
    Icon: BarChart3,
  },
  bing: {
    label: 'Bing Webmaster Tools',
    noun: 'Bing site',
    console: 'Bing Webmaster Tools',
    Icon: Globe,
  },
  merchant_center: {
    label: 'Google Merchant Center',
    noun: 'Merchant Center account',
    console: 'Merchant Center',
    Icon: ShoppingBag,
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
    connectProvider: IntegrationProvider;
  }
> = {
  google: {
    title: 'Google',
    connectProvider: 'gsc',
  },
  microsoft: {
    title: 'Bing',
    connectProvider: 'bing',
  },
};
