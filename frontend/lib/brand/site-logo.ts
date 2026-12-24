import type { Project } from '@citeladder/contracts';

import { logoDomain } from './logo-dev';

type SiteOwners = Readonly<
  Pick<Project, 'website_url' | 'owned_domains'> & {
    brand: Pick<Project['brand'], 'logo_url'>;
    competitors: readonly Pick<Project['competitors'][number], 'domains' | 'logo_url'>[];
  }
>;

const onDomain = (host: string, domains: readonly (string | null)[]) =>
  domains.some((entry) => {
    const domain = logoDomain(entry)?.replace(/^www\./u, '');
    return domain ? host === domain || host.endsWith(`.${domain}`) : false;
  });

export function siteLogo(project: SiteOwners | null, site: string | null): string | null {
  const host = logoDomain(site);
  if (!project || !host) return null;
  if (onDomain(host, [project.website_url, ...project.owned_domains]))
    return project.brand.logo_url ?? null;
  return project.competitors.find((rival) => onDomain(host, rival.domains))?.logo_url ?? null;
}
