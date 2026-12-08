import { add, init, setUserId, track, type Types } from '@amplitude/analytics-browser';

const apiKey = process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY;
let started = false;

function withoutQueryOrHash(value: unknown): unknown {
  if (typeof value !== 'string' || !/^https?:\/\//.test(value)) return value;
  const url = new URL(value);
  return url.origin + url.pathname;
}

export const stripUrlDetails: Types.EnrichmentPlugin = {
  name: 'citeladder-strip-url-details',
  type: 'enrichment',
  execute(event) {
    if (!event.event_properties) return Promise.resolve(event);
    const properties = Object.entries(event.event_properties).map(([key, value]) => [
      key,
      withoutQueryOrHash(value),
    ]);
    return Promise.resolve({ ...event, event_properties: Object.fromEntries(properties) });
  },
};

export function startProductAnalytics(userId?: string): void {
  if (!apiKey) return;
  if (started) {
    if (userId) setUserId(userId);
    return;
  }
  started = true;
  add(stripUrlDetails);
  init(apiKey, userId, {
    serverZone: 'US',
    autocapture: {
      pageViews: true,
      sessions: true,
      formInteractions: true,
      attribution: false,
      fileDownloads: false,
      elementInteractions: false,
      frustrationInteractions: false,
      networkTracking: false,
      webVitals: false,
      pageUrlEnrichment: false,
    },
    remoteConfig: { fetchRemoteConfig: false },
    enableDiagnostics: false,
  });
}

export function trackSignedUp(): void {
  startProductAnalytics();
  track('Signed Up');
}
