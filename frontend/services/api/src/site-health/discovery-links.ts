import { policy } from '../config.ts';
import { canonicalUrl } from './url-identity.ts';

const TRACKING = new Set(policy.site_health.tracking_params);

function rewriteHref(href: string) {
  const match = /%3f/iu.exec(href);
  if (href.includes('?') || !match) return null;
  const query = href
    .slice(match.index + 3)
    .replaceAll(/%3d/giu, '=')
    .replaceAll(/%26/giu, '&');
  const separator = query.indexOf('=');
  if (separator < 0 || !TRACKING.has(query.slice(0, separator).toLowerCase())) return null;
  return `${href.slice(0, match.index)}?${query}`;
}

export function linkTargetUrl(href: string, baseUrl: string) {
  return canonicalUrl(rewriteHref(href) ?? href, baseUrl);
}
