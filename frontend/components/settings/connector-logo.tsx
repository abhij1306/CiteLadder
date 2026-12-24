import { BrandMark } from '@/components/ui/brand-mark';
import { GlyphMark } from '@/components/ui/engine-mark';
import { Icon } from '@/components/ui/icon';
import { Plug } from '@/lib/icons';

const FILES: Readonly<Record<string, { light: string; dark?: string }>> = {
  notion: { light: 'notion.png' },
  linear: { light: 'linear.svg', dark: 'linear-white.svg' },
  atlassian: { light: 'jira.svg' },
  wordpress: { light: 'wordpress.png', dark: 'wordpress-white.png' },
  webflow: { light: 'webflow.svg' },
  slack: { light: 'slack.svg' },
};
const FOLDER = '/brand/integrations/';
const GOOGLE: ReadonlySet<string> = new Set(['googledrive', 'googledocs']);
export function ConnectorLogo({ id, name }: Readonly<{ id: string; name: string }>) {
  if (GOOGLE.has(id)) return <GlyphMark glyph="google" />;
  const files = FILES[id];
  if (!files) return <Icon icon={Plug} tone="ink-2" />;
  if (!files.dark) return <BrandMark name={name} logoUrl={`${FOLDER}${files.light}`} />;
  return (
    <>
      <span data-theme-art="light">
        <BrandMark name={name} logoUrl={`${FOLDER}${files.light}`} />
      </span>
      <span data-theme-art="dark">
        <BrandMark name={name} logoUrl={`${FOLDER}${files.dark}`} />
      </span>
    </>
  );
}
