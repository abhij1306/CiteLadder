import type { ComponentPropsWithRef, ReactNode } from 'react';
import { Slot, Slottable } from '@radix-ui/react-slot';
import { ProjectLink } from '@/components/ui/project-link';
import { ExternalHttpLink } from '@/components/ui/external-http-link';
import { textRoleClass, type TextRole } from '@/components/ui/text-role';
import { ArrowUpRight } from '@/lib/icons';
import { parseAbsoluteHttpUrl } from '@/lib/safe-http-url';
import { cn } from '@/lib/utils';

/**
 * TextLink — the text link, with the 2px focus ring.
 *
 * Where it stands decides its underline (decision D13). A link set at a type
 * role stands on its own in a list, table, row or card (an item title, a
 * URL, "Ask agent about this page"): its place says it is a link, so it is
 * underlined only on hover and keyboard focus. A link inside a sentence
 * (`text="inherit"`) is underlined at rest, so it never depends on colour
 * alone.
 *
 *   tone `ink` (default, the app): `ink`; in a sentence a `line-control`
 *     underline that turns `ink` on hover.
 *   tone `prose` (long reading copy): `accent-ink` with a solid
 *     underline that thickens on hover.
 *   tone `muted` (footers, metadata): `ink-secondary`, underlined on hover.
 *
 *   variant `internal` — an app route, scoped to the active project (or
 *     `projectId`) through `ProjectLink`.
 *   variant `external` — an API-supplied http(s) URL: a new tab, `noopener
 *     noreferrer`, a 14px `arrow-up-right` and "(opens in a new tab)" for
 *     assistive tech. An unsafe or missing URL renders as plain text.
 *
 * `text` is the type role the link sits at (`control` by default; `inherit`
 * only inside a sentence: a link in a list or table cell takes the role of
 * its text). `asChild` keeps the recipe on a link the caller owns.
 */
type TextLinkVariant = 'internal' | 'external';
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
  );
  return text === 'inherit' ? recipe : cn(textRoleClass(text), recipe);
}

type TextLinkTarget =
  | {
      variant?: 'internal';
      href?: string | null;
      projectId?: string | null;
      asChild?: false;
    }
  | {
      variant: 'external';
      href?: string | null;
      projectId?: never;
      asChild?: false;
    }
  | {
      variant?: TextLinkVariant;
      href?: never;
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
  'target-shrink': 'inline-flex min-h-target min-w-0 items-center',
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

export function TextLink({
  variant = 'internal',
  underline = 'always',
  text = underline === 'hover' ? 'inherit' : 'link',
  truncate = false,
  href,
  projectId,
  asChild = false,
  box,
  children,
  ...props
}: TextLinkProps) {
  const className = box && BOX[box];
  if (variant === 'external' && !asChild && !parseAbsoluteHttpUrl(href)) {
    return (
      <span
        className={cn(
          text === 'inherit' ? className : cn(textRoleClass(text), className),
          'no-underline',
        )}
        title={props.title}
      >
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
  if (variant === 'external') {
    return (
      <Slot className={classes}>
        <ExternalHttpLink {...props} href={href}>
          {content}
        </ExternalHttpLink>
      </Slot>
    );
  }
  return (
    <Slot className={classes}>
      <ProjectLink {...props} href={href ?? ''} projectId={projectId}>
        {content}
      </ProjectLink>
    </Slot>
  );
}
