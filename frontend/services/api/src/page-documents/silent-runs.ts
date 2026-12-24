import { phrasing } from 'hast-util-phrasing';
import rehypeParse from 'rehype-parse';
import { unified, type Plugin } from 'unified';

const parser = unified().use(rehypeParse, { fragment: true });
export type Root = ReturnType<typeof parser.parse>;
type Child = Root['children'][number];
type Element = Extract<Child, { type: 'element' }>;
export type Inner = Element['children'][number];
type Parent = { children: (Child | Inner)[] };

const RUN = 8;
const FLOW_SEEN_BY_LISTS = 2;
const BOUNDARIES = new Set(['br', 'dd', 'div', 'dt', 'hr', 'li', 'option', 'p', 'td', 'th', 'tr']);

function nested(run: Inner[]): Inner[] {
  let level = run;
  while (level.length > RUN)
    level = Array.from({ length: Math.ceil(level.length / RUN) }, (_, at) => ({
      type: 'element' as const,
      tagName: 'span',
      properties: {},
      children: level.slice(at * RUN, (at + 1) * RUN),
    }));
  return level;
}

function nestedRun(run: Inner[]): Inner[] {
  const kept: Inner[] = [];
  let rest: Inner[] = [];
  let flow = 0;
  for (const [at, child] of run.entries())
    if (at < RUN || (!phrasing(child) && child.type === 'element' && flow++ < FLOW_SEEN_BY_LISTS)) {
      kept.push(...nested(rest), child);
      rest = [];
    } else rest.push(child);
  return [...kept, ...nested(rest)];
}

function nestSilentRuns(node: Parent): boolean {
  const children: Parent['children'] = [];
  let run: Inner[] = [];
  let silent = true;
  const close = () => {
    children.push(...nestedRun(run));
    run = [];
  };
  for (const child of node.children) {
    if (child.type !== 'doctype' && isSilent(child)) run.push(child);
    else {
      close();
      children.push(child);
      silent = false;
    }
  }
  close();
  node.children = children;
  return silent;
}

function isSilent(node: Inner): boolean {
  if (node.type === 'text') return !/\S/u.test(node.value);
  if (node.type !== 'element') return true;
  const silent = nestSilentRuns(node);
  return (silent || node.tagName === 'rp') && !BOUNDARIES.has(node.tagName);
}

export const nestedSilentRuns: Plugin<[], Root> = () => (tree) => {
  nestSilentRuns(tree);
};
