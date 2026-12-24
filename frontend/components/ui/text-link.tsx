import type { ComponentPropsWithRef, ReactNode } from 'react';
import { Slot, Slottable } from '@radix-ui/react-slot';
import { ProjectLink } from '@/components/ui/project-link';
import { ExternalHttpLink } from '@/components/ui/external-http-link';
import { textRoleClass, type TextRole } from '@/components/ui/text-role';
import { ArrowUpRight } from '@/lib/icons-shell';
import { parseAbsoluteHttpUrl } from '@/lib/safe-http-url';
import { cn } from '@/lib/utils';
import { TOUCH_HIT } from '@/components/ui/link-look';

type TextLinkVariant = 'internal' | 'external' | 'site';
export type TextLinkText = TextRole | 'inherit';

const UNDERLINE = {
  always:
    'decoration-control-line hover:decoration-link focus-visible:decoration-link app:text-accent-text app:decoration-transparent app:hover:text-accent-hover',
  hover: 'decoration-transparent hover:decoration-link focus-visible:decoration-link',
} as const;

export type TextLinkUnderline = keyof typeof UNDERLINE;

function textLinkClasses({
  text,
  underline,
}: Readonly<{ text: TextLinkText; underline: TextLinkUnderline }>) {
  const recipe = cn(
    'focus-ring rounded-mark underline decoration-1 underline-offset-3 app:link-rule app:underline-offset-4 transition-[color,text-decoration-color]',
    UNDERLINE[underline],
    TOUCH_HIT,
  );
  return cn(roleClass(text), recipe);
}

const roleClass = (text: TextLinkText) => (text === 'inherit' ? undefined : textRoleClass(text));

type TextLinkTarget =
  | {
      variant?: 'internal';
      href?: string | null;
      projectId?: string | null;
      newTab?: never;
      asChild?: false;
    }
  | {
      variant: 'external';
      href?: string | null;
      projectId?: never;
      newTab?: never;
      asChild?: false;
    }
  | {
      variant: 'site';
      href: string;
      newTab?: boolean;
      projectId?: never;
      asChild?: false;
    }
  | {
      variant?: TextLinkVariant;
      href?: never;
      newTab?: never;
      projectId?: never;
      asChild: true;
    };

const BOX = {
  shrink: 'min-w-0',
  row: 'flex min-w-0',
  'row-full': 'flex max-w-full min-w-0',
  'row-fit': 'flex w-fit max-w-full min-w-0 items-center',
  'row-glyph': 'flex min-w-0 items-center [&>svg]:shrink-0',
  target: 'inline-flex min-h-target items-center',
  go: 'inline-flex min-h-target items-center whitespace-nowrap rounded-control -mx-1.5 px-1.5 hover:overlay-hover',
  'target-shrink': 'inline-flex min-h-target max-w-full min-w-0 items-center',
  start: 'justify-self-start',
  end: 'ms-auto',
  fit: 'w-fit',
  nowrap: 'whitespace-nowrap',
  block: 'block min-w-0',
  'row-center': 'flex min-w-0 items-center',
  'fill-phone': 'phone:flex-1 min-w-0',
} as const;

type TextLinkProps = Readonly<
  Omit<ComponentPropsWithRef<'a'>, 'href' | 'className' | 'style'> &
    TextLinkTarget & {
      text?: TextLinkText;
      underline?: TextLinkUnderline;
      truncate?: boolean;
      box?: keyof typeof BOX;
      children: ReactNode;
    }
>;

export function SiteAnchor({
  href,
  newTab = false,
  children,
  ...props
}: Readonly<
  Omit<ComponentPropsWithRef<'a'>, 'href' | 'target' | 'rel'> & { href: string; newTab?: boolean }
>) {
  return (
    <a {...props} href={href} {...(newTab ? { target: '_blank', rel: 'noreferrer' } : {})}>
      {children}
    </a>
  );
}

function withGlyphs(variant: TextLinkVariant, children: ReactNode): ReactNode[] {
  const label = <Slottable key="label">{children}</Slottable>;
  if (variant === 'external') {
    const glyph = (
      <ArrowUpRight
        key="glyph"
        className="align-glyph ms-0.5 inline size-3.5 [:root:not([data-public-surface])_&]:ms-2"
        aria-hidden
      />
    );
    const split = typeof children === 'string' ? /^(.*\s)?(\S+)\s*$/su.exec(children) : null;
    return [
      ...(split
        ? [
            split[1] ?? '',
            <span key="tail" className="whitespace-nowrap">
              {split[2]}
              {glyph}
            </span>,
          ]
        : [label, glyph]),
      ' ',
      <span key="note" className="sr-only">
        (opens in a new tab)
      </span>,
    ];
  }
  return [label];
}

type LinkTargetProps = Omit<TextLinkProps, 'text' | 'underline' | 'truncate' | 'box'> & {
  variant: TextLinkVariant;
};

function LinkTarget({ variant, href, projectId, newTab, children, ...props }: LinkTargetProps) {
  if (variant === 'site')
    return (
      <SiteAnchor {...props} href={href ?? ''} newTab={newTab}>
        {children}
      </SiteAnchor>
    );
  if (variant === 'external')
    return (
      <ExternalHttpLink {...props} href={href}>
        {children}
      </ExternalHttpLink>
    );
  return (
    <ProjectLink {...props} href={href ?? ''} projectId={projectId}>
      {children}
    </ProjectLink>
  );
}

export function TextLink({
  variant = 'internal',
  box,
  underline = box === 'go' ? 'hover' : 'always',
  text = box === 'go' || underline === 'always' ? 'plain' : 'inherit',
  truncate = false,
  asChild = false,
  children,
  ...props
}: TextLinkProps) {
  const className = box && BOX[box];
  if (variant === 'external' && !asChild && !parseAbsoluteHttpUrl(props.href)) {
    return (
      <span className={cn(roleClass(text), className, 'no-underline')} title={props.title}>
        {children}
      </span>
    );
  }
  const classes = cn(textLinkClasses({ text, underline }), truncate && 'truncate', className);
  const content = withGlyphs(variant, children);
  if (asChild) {
    return (
      <Slot {...props} className={classes}>
        {content}
      </Slot>
    );
  }
  return (
    <Slot className={classes}>
      <LinkTarget {...props} variant={variant}>
        {content}
      </LinkTarget>
    </Slot>
  );
}
