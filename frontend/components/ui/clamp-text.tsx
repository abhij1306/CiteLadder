import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { isTextCut, Tooltip } from '@/components/ui/tooltip';
import {
  textRoleClass,
  TEXT_TONE_CLASS,
  type StatusTextTone,
  type TextRole,
} from '@/components/ui/text-role';
import { MEDIA } from '@/lib/breakpoints';
import { urlCut } from '@/lib/format';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

const cutWatchers = new WeakMap<Element, Set<() => void>>();
let cutObserver: ResizeObserver | null = null;

function watchCut(node: Element, onChange: () => void) {
  if (typeof ResizeObserver === 'undefined') return () => undefined;
  cutObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries)
      for (const watcher of cutWatchers.get(entry.target) ?? []) watcher();
  });
  const watchers = cutWatchers.get(node) ?? new Set();
  watchers.add(onChange);
  cutWatchers.set(node, watchers);
  cutObserver.observe(node);
  return () => {
    watchers.delete(onChange);
    if (watchers.size > 0) return;
    cutWatchers.delete(node);
    cutObserver?.unobserve(node);
  };
}

const INTERACTIVE = 'a[href], button, [role="button"], [role="link"], [role="tab"], label';

export function useCut(
  ref: RefObject<HTMLElement | null>,
  measure: (node: HTMLElement) => boolean = isTextCut,
) {
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (node.parentElement?.closest(INTERACTIVE) || node.querySelector(INTERACTIVE)) return;
    const update = () => setCut(node.clientWidth > 0 && measure(node));
    update();
    return watchCut(node, update);
  }, [ref, measure]);
  return cut;
}

function clampClasses({
  lines,
  phoneWrap,
  grow,
}: Readonly<{ lines: 1 | 2; phoneWrap: boolean; grow: boolean }>) {
  return cn(
    'block min-w-0',
    lines === 1 ? 'truncate' : 'line-clamp-2',
    phoneWrap && 'phone:whitespace-normal phone:break-words',
    grow && 'grow basis-60',
  );
}

const BOX = {
  flex: 'flex-1',
  fill: 'min-w-0 flex-1',
  'fill-desktop': 'phone:hidden min-w-0 flex-1',
  shrink: 'min-w-0',
  'fixed-full': 'max-w-full shrink-0',
  'phone-row': 'phone:basis-full min-w-0',
  wrap: 'whitespace-normal',
  measure: 'max-w-56!',
  'cell-title': 'flex min-w-0 items-baseline gap-2',
  'ledger-label': 'basis-[15rem] grow',
  'fill-rest': 'w-0 grow',
} as const;

export function ClampText({
  children,
  lines = 1,
  tooltip,
  tone,
  text,
  numeric = false,
  box,
  rowTitle = false,
  phoneWrap = false,
  grow = false,
  wrapOnPublic = false,
}: Readonly<{
  children: ReactNode;
  lines?: 1 | 2;
  tooltip?: ReactNode;
  tone?: StatusTextTone;
  text?: TextRole;
  numeric?: boolean;
  box?: keyof typeof BOX;
  rowTitle?: boolean;
  phoneWrap?: boolean;
  grow?: boolean;
  wrapOnPublic?: boolean;
}>) {
  const ref = useRef<HTMLSpanElement>(null);
  const middle = useMiddleCut(children, lines === 1 && !phoneWrap);
  const { measure } = middle;
  const cut = useCut(ref, measure);
  const [fullText, setFullText] = useState('');
  const openWhenCut = (node: HTMLElement) => {
    if (!measure(node)) return false;
    setFullText(node.textContent ?? '');
    return true;
  };
  return (
    <Tooltip content={tooltip ?? fullText} shouldOpen={openWhenCut}>
      <span
        ref={ref}
        data-truncated={cut || undefined}
        data-row-title={rowTitle || undefined}
        data-cut-middle={middle.mark}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={cut ? 0 : undefined}
        className={cn(
          clampClasses({ lines, phoneWrap, grow }),
          cut && 'rounded-mark',
          text && textRoleClass(text),
          numeric && 'tabular-nums',
          tone && TEXT_TONE_CLASS[tone],
          box && BOX[box],
          wrapOnPublic && 'site:overflow-visible site:whitespace-normal site:wrap-anywhere',
          middle.className,
        )}
      >
        <ClampContent parts={middle.parts}>{children}</ClampContent>
      </span>
    </Tooltip>
  );
}

const ONE_TOKEN = /^(?:\/|\S[^\s.@/]*[.@/])\S+$/u;

type CutParts = Readonly<
  | { kind: 'middle'; head: string; tail: string }
  | { kind: 'host'; host: string; head: string; tail: string }
>;

const LEADING_HOST = /^[^\s/@]+\.[^\s/@]+(?=\/)/u;

function useMiddleCut(children: ReactNode, single: boolean) {
  const phone = useMediaQuery(MEDIA.phone);
  const parts = phone && single ? middleCut(children) : null;
  return parts
    ? { parts, measure: isTextOrPartCut, mark: '', className: 'phone:flex' }
    : { parts, measure: isTextCut, mark: undefined, className: undefined };
}

function ClampContent({
  parts,
  children,
}: Readonly<{ parts: CutParts | null; children: ReactNode }>) {
  if (!parts) return children;
  if (parts.kind === 'host')
    return (
      <>
        <span className="phone:max-w-[calc(100%-1rem)] phone:shrink-0 phone:truncate">
          {parts.host}
        </span>
        {parts.head ? (
          <span className="phone:min-w-4 phone:shrink-[999] phone:truncate">{parts.head}</span>
        ) : null}
        <span className="phone:min-w-0 phone:truncate">{parts.tail}</span>
      </>
    );
  return (
    <>
      <span className="phone:min-w-4 phone:truncate">{parts.head}</span>
      <span className="phone:max-w-[calc(100%-1rem)] phone:min-w-0 phone:shrink-0 phone:truncate">
        {parts.tail}
      </span>
    </>
  );
}

function middleCut(children: ReactNode): CutParts | null {
  if (typeof children !== 'string' || !ONE_TOKEN.test(children)) return null;
  const parts = urlCut(children);
  const [host] = LEADING_HOST.exec(children) ?? [];
  if (host === undefined) {
    const at = children.indexOf('@');
    if (at > 0) return { kind: 'middle', head: children.slice(0, at), tail: children.slice(at) };
    return parts.head ? { kind: 'middle', ...parts } : null;
  }
  return parts.head.length > host.length
    ? { kind: 'host', ...parts, host, head: parts.head.slice(host.length) }
    : { kind: 'host', host, head: '', tail: children.slice(host.length) };
}

function isTextOrPartCut(node: HTMLElement) {
  return isTextCut(node) || [...node.children].some(isTextCut);
}

const URL_KEEP = ['segment', 'words'] as const;
const NO_NEED: readonly number[] = [];

export function UrlCutParts({ text }: Readonly<{ text: string }>) {
  const ref = useRef<HTMLSpanElement>(null);
  const step = useCutStep(ref, { text, split: urlCut(text).head !== '' });
  const keep = URL_KEEP[step];
  const { head, tail } = keep ? urlCut(text, keep) : { head: '', tail: text };
  if (!head)
    return (
      <span ref={ref} className="max-w-full min-w-0 truncate">
        {text}
      </span>
    );
  return (
    <>
      <span className="min-w-4 truncate">{head}</span>
      <span ref={ref} className="max-w-[calc(100%-1rem)] min-w-0 shrink-0 truncate">
        {tail}
      </span>
    </>
  );
}

type CutStep = Readonly<{ text: string; need: readonly number[] }>;

function useCutStep(
  ref: RefObject<HTMLSpanElement | null>,
  { text, split }: Readonly<{ text: string; split: boolean }>,
) {
  const [cutStep, setCutStep] = useState<CutStep | null>(null);
  const need = cutStep?.text === text ? cutStep.need : NO_NEED;
  useEffect(() => {
    const node = ref.current;
    const frame = node?.parentElement;
    if (!split || !node || !frame) return;
    const update = () => {
      const back = need.at(-1);
      if (back !== undefined && frame.clientWidth >= back) {
        setCutStep({ text, need: need.slice(0, -1) });
        return;
      }
      if (need.length >= URL_KEEP.length || !isTextCut(node)) return;
      const head = node.previousElementSibling?.clientWidth ?? 0;
      setCutStep({ text, need: [...need, node.scrollWidth + head] });
    };
    update();
    return watchCut(frame, update);
  }, [ref, text, split, need]);
  return need.length;
}
