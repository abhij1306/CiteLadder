import { panel, note } from './panel';
import { overviewPanel, siteHealthPanel, sourcesPanel } from './panels';
import type { AppState, Controller } from './controller';
import type { PanelResult } from './evidence';
import { trendsPanel } from './trend-panel';

type OpenLink = (url: string) => void;

function resultPanel(result: PanelResult, openLink: OpenLink) {
  const { selection, evidence } = result;
  const link = { href: result.links.application, open: openLink };
  switch (selection.view) {
    case 'overview':
      return overviewPanel({ evidence, selection, link });
    case 'trends':
      return trendsPanel({ evidence, selection, link });
    case 'sources':
      return sourcesPanel({ evidence, selection, link });
    case 'site_health':
      return siteHealthPanel({ evidence, link });
    default:
      return selection.view satisfies never;
  }
}

function view(state: AppState, openLink: OpenLink) {
  switch (state.kind) {
    case 'loading':
      return panel({ title: 'CiteLadder' }, note('Loading CiteLadder evidence…'));
    case 'failed':
      return panel({ title: 'CiteLadder' }, note(state.message, true));
    case 'shown':
      return resultPanel(state.result, openLink);
    default:
      return state satisfies never;
  }
}

export function mount(
  root: HTMLElement,
  { controller, openLink }: Readonly<{ controller: Controller; openLink: OpenLink }>,
) {
  const draw = () => root.replaceChildren(view(controller.getSnapshot(), openLink));
  draw();
  return controller.subscribe(draw);
}
