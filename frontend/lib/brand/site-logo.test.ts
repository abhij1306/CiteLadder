import { describe, expect, it } from 'vite-plus/test';

import { siteLogo } from './site-logo';

const project = {
  website_url: 'https://www.acme.example',
  owned_domains: ['help.acme.example'],
  brand: { logo_url: '/brand/logo' },
  competitors: [{ domains: ['rival.example'], logo_url: '/rival/logo' }],
};

describe('siteLogo', () => {
  it.each([
    { site: 'acme.example', logo: '/brand/logo' },
    { site: 'www.rival.example', logo: '/rival/logo' },
    { site: 'shop.rival.example', logo: '/rival/logo' },
    { site: 'notrival.example', logo: null },
    { site: null, logo: null },
  ])('gives $site the logo $logo', ({ site, logo }) => {
    expect(siteLogo(project, site)).toBe(logo);
  });
});
