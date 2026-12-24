import { policy } from '../config.ts';

const trackingParams = new Set<string>(policy.internal_links.tracking_params);
const isTracking = (name: string) =>
  trackingParams.has(name) ||
  policy.internal_links.tracking_param_prefixes.some((prefix) => name.startsWith(prefix));

export function linkUrl(value: string, base: string): string | null {
  try {
    const url = new URL(value, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    const params = [...url.searchParams];
    const kept = params.filter(([name]) => !isTracking(name.toLowerCase()));
    if (kept.length < params.length) url.search = new URLSearchParams(kept).toString();
    return url.href;
  } catch {
    return null;
  }
}
