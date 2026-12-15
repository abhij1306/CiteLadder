import { lazy, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';

import { pageSection } from '@/components/layout/nav-items';
import { PageTitleContext } from '@/components/layout/page-title-context';
import { ShellContext } from '@/components/layout/shell-context';
import { NavMenuButton } from '@/components/ui/app-shell';
import type { Crumb } from '@/components/ui/breadcrumb';
import { FilterBar, type FilterBarProps } from '@/components/ui/filter-bar';
import { LazyIsland } from '@/components/ui/lazy-island';
import { Masthead, usePublishedHeight } from '@/components/ui/masthead';
import {
  MastheadOverflow,
  MastheadPrimarySlot,
  PageEmptyOfferProvider,
} from '@/components/ui/masthead-actions';
import { PageFilterBandContext, PageTabEndContext } from '@/components/templates/page-tab-end';
import { Inline } from '@/components/ui/layout';
import {
  PageBody,
  PageFilterBand,
  PageHeadingRow,
  PageTabBand,
  PageTitle,
  PageWidthFrame,
  type PageVariant,
  type PageWidth,
} from '@/components/ui/page-chrome';
import { StickyBand } from '@/components/ui/sticky-band';
import { resolveTitle, routeWidth } from '@/lib/navigation/app-routes';
import { useUrlSearch } from '@/lib/navigation/url-params';
import { MEDIA } from '@/lib/breakpoints';
import { useMediaQuery } from '@/lib/use-media-query';
import { routeTrail } from '@/lib/navigation/route-trail';

const Breadcrumb = lazy(() =>
  import('@/components/ui/breadcrumb').then(({ Breadcrumb }) => ({ default: Breadcrumb })),
);

export type PageFrameSlots = Readonly<{
  width?: Extract<PageWidth, 'full'>;
  title?: string;
  trail?: readonly Crumb[];
  crumb?: Pick<Crumb, 'label' | 'mark'>;
  actions?: ReactNode;
  tabs?: ReactNode;
  filters?: FilterBarProps;
}>;

export function PageFrame({
  title,
  trail,
  crumb,
  actions,
  tabs,
  filters,
  fill,
  width: widthOverride,
  variant = 'page',
  children,
}: PageFrameSlots &
  Readonly<{
    fill?: true;
    variant?: PageVariant;
    children: ReactNode;
  }>) {
  const { pathname, resolved, parents, width, headed, narrow } = usePageLayout({
    title,
    trail,
    fill,
    widthOverride,
    variant,
  });
  const strips = Boolean(tabs || filters);
  const [tabEnd, setTabEnd] = useState<HTMLElement | null>(null);
  return (
    <PageEmptyOfferProvider>
      <PageTabEndContext value={tabEnd}>
        <PageWidthFrame width={width}>
          <PageMasthead
            pathname={pathname}
            title={resolved}
            parents={parents}
            crumb={crumb}
            heading={!headed}
            actions={variant === 'thread' || narrow ? actions : undefined}
          />
          {headed ? (
            <PageHeading
              title={resolved}
              named={parents.length > 0}
              narrow={narrow}
              actions={variant === 'page' ? actions : undefined}
              strips={strips}
              width={width}
            />
          ) : null}
          {strips ? <PageStrips tabs={tabs} filters={filters} onTabEnd={setTabEnd} /> : null}
          <PageBody width={width} variant={variant}>
            {children}
          </PageBody>
        </PageWidthFrame>
      </PageTabEndContext>
    </PageEmptyOfferProvider>
  );
}

function PageMasthead({
  pathname,
  title,
  parents,
  crumb,
  heading,
  actions,
}: Readonly<{
  pathname: string;
  title: string;
  parents: readonly Crumb[];
  crumb: PageFrameSlots['crumb'];
  heading: boolean;
  actions: ReactNode;
}>) {
  const shell = useContext(ShellContext);
  const navDrawer = shell?.navDrawer;
  const searchParams = useUrlSearch();
  return (
    <Masthead
      title={title}
      section={mastheadSection(pageSection(pathname, searchParams), parents[0]?.label ?? title)}
      crumb={
        parents.length > 0 ? (
          <LazyIsland failed={null} label="breadcrumb" defects="contain">
            <Breadcrumb parts={[...parents, crumb ?? { label: title }]} />
          </LazyIsland>
        ) : null
      }
      lead={
        navDrawer ? <NavMenuButton expanded={navDrawer.open} onOpen={navDrawer.onOpen} /> : null
      }
      search={shell?.searchTrigger}
      heading={heading}
      actions={actions}
      end={shell?.agentTrigger}
    />
  );
}

function usePageLayout({
  title,
  trail,
  fill,
  widthOverride,
  variant,
}: Readonly<{
  title: string | undefined;
  trail: readonly Crumb[] | undefined;
  fill: true | undefined;
  widthOverride: PageWidth | undefined;
  variant: PageVariant;
}>) {
  const pathname = useLocation().pathname ?? '';
  const resolved = useRouteTitle(title, pathname);
  const parents = trail ?? routeTrail(pathname);
  const width: PageWidth = fill ? 'fill' : (widthOverride ?? routeWidth(pathname));
  const narrow = useMediaQuery(MEDIA.compact);
  return {
    pathname,
    resolved,
    parents,
    width,
    narrow,
    headed: variant === 'page' || parents.length > 0,
  };
}

function PageHeading({
  title,
  named,
  narrow,
  actions,
  strips,
  width,
}: Readonly<{
  title: string;
  named: boolean;
  narrow: boolean;
  actions?: ReactNode;
  strips: boolean;
  width: PageWidth;
}>) {
  const block = useRef<HTMLDivElement>(null);
  usePublishedHeight(block, '--page-heading-block-size');
  const [primarySlot, setPrimarySlot] = useState<HTMLElement | null>(null);
  if (narrow)
    return (
      <PageHeadingRow ref={block} width={width} strips={strips}>
        {named ? (
          <div className="phone:not-sr-only sr-only min-w-0">
            <PageTitle>{title}</PageTitle>
          </div>
        ) : (
          <h1 className="sr-only">{title}</h1>
        )}
      </PageHeadingRow>
    );
  return (
    <PageHeadingRow ref={block} width={width} strips={strips}>
      <PageTitle>{title}</PageTitle>
      {actions === undefined ? null : (
        <Inline data-page-actions="" justify="end" wrap box="end">
          <MastheadPrimarySlot value={primarySlot}>
            <MastheadOverflow label="Page actions">{actions}</MastheadOverflow>
          </MastheadPrimarySlot>
          <span ref={setPrimarySlot} data-masthead-primary="" className="contents" />
        </Inline>
      )}
    </PageHeadingRow>
  );
}

function PageStrips({
  tabs,
  filters,
  onTabEnd,
}: Pick<PageFrameSlots, 'tabs' | 'filters'> &
  Readonly<{ onTabEnd: (slot: HTMLElement | null) => void }>) {
  const strips = useRef<HTMLDivElement>(null);
  usePublishedHeight(strips, '--strips-block-size');
  return (
    <StickyBand ref={strips}>
      {tabs ? <PageTabBand endRef={onTabEnd}>{tabs}</PageTabBand> : null}
      {filters ? (
        <PageFilterBand>
          <PageFilterBandContext value>
            <FilterBar {...filters} />
          </PageFilterBandContext>
        </PageFilterBand>
      ) : null}
    </StickyBand>
  );
}

function mastheadSection(section: Readonly<{ title: string }>, firstName: string) {
  return section.title === firstName ? null : section;
}

function useRouteTitle(title: string | undefined, pathname: string) {
  const setTitle = useContext(PageTitleContext);
  useLayoutEffect(() => {
    if (!setTitle || title === undefined) return;
    setTitle(title);
    return () => {
      setTitle((current) => (current === title ? undefined : current));
    };
  }, [setTitle, title]);
  return title ?? resolveTitle(pathname);
}
