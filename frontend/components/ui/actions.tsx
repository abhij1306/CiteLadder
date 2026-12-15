import { useContext, type ComponentProps, type ReactNode } from 'react';

import { Button, ButtonLead, type ButtonProps, type ButtonVariant } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ProjectLink } from '@/components/ui/project-link';
import { Copy, ICONS, Plug, Plus, Rocket, type IconGlyph } from '@/lib/icons-shell';

type ActionPreset = Readonly<{ label: string; variant: ButtonVariant; icon?: IconGlyph }>;

export const ACTIONS = {
  launchRun: { label: 'Launch run', variant: 'primary', icon: Rocket },
  addPrompts: { label: 'Add prompts', variant: 'secondary', icon: Plus },
  addTopics: { label: 'Add topics', variant: 'secondary', icon: Plus },
  askAgent: { label: 'Ask agent', variant: 'secondary', icon: ICONS.agent },
  workWithAgent: { label: 'Work with agent', variant: 'quiet' },
  openAction: { label: 'Open Action', variant: 'quiet' },
  viewEvidence: { label: 'View evidence', variant: 'quiet' },
  markImplemented: { label: 'Mark implemented', variant: 'secondary' },
  runCrawl: { label: 'Run new crawl', variant: 'secondary', icon: Rocket },
  connectGoogle: { label: 'Connect Google', variant: 'secondary', icon: Plug },
  connectCrawlLogs: { label: 'Connect crawl logs', variant: 'secondary', icon: Plug },
  copy: { label: 'Copy', variant: 'secondary', icon: Copy },
} as const satisfies Record<string, ActionPreset>;

type ActionName = keyof typeof ACTIONS;

type ActionButtonProps = Omit<ButtonProps, 'variant' | 'asChild' | 'children'> & {
  action: ActionName;
  href?: string;
  secondary?: boolean;
};

export function ActionButton({
  action,
  href,
  secondary = false,
  ...props
}: Readonly<ActionButtonProps>) {
  const lead = useContext(ButtonLead);
  const named: ActionPreset = ACTIONS[action];
  const preset: ActionPreset = {
    ...named,
    variant: shownVariant(named.variant, { lead, secondary }),
  };
  const content = (
    <>
      {preset.icon ? <Icon icon={preset.icon} /> : null}
      {preset.label}
    </>
  );
  if (href === undefined) {
    return (
      <Button {...props} variant={preset.variant}>
        {content}
      </Button>
    );
  }
  if (!lead) {
    return (
      <QuietLink href={href} aria-label={props['aria-label']}>
        {preset.label}
      </QuietLink>
    );
  }
  return (
    <Button asChild variant={preset.variant} aria-label={props['aria-label']}>
      <ProjectLink href={href}>{content}</ProjectLink>
    </Button>
  );
}

function shownVariant(
  variant: ButtonVariant,
  { lead, secondary }: Readonly<{ lead: boolean; secondary: boolean }>,
): ButtonVariant {
  if (secondary && variant === 'primary') return 'secondary';
  if (lead && variant === 'quiet') return 'secondary';
  return variant;
}

export function QuietLink(props: Readonly<ComponentProps<typeof ProjectLink>>) {
  return (
    <Button asChild variant="quiet">
      <ProjectLink {...props} />
    </Button>
  );
}

export function HoverActions({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100">
      {children}
    </div>
  );
}
