import type { HostContext } from './host';
import { isRecord } from './read';

export const HOST_COLORS = [
  '--color-background-primary',
  '--color-background-secondary',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-tertiary',
  '--color-border-secondary',
  '--color-border-tertiary',
  '--color-ring-primary',
] as const;
const EDGES = ['top', 'right', 'bottom', 'left'] as const;

function wearColors(page: HTMLElement, variables: unknown) {
  const offered = isRecord(variables) ? variables : {};
  const colors = HOST_COLORS.flatMap((name) => {
    const value = offered[name];
    return typeof value === 'string' && value ? [{ name, value }] : [];
  });
  const complete = colors.length === HOST_COLORS.length;
  page.toggleAttribute('data-host-colors', complete);
  for (const name of HOST_COLORS) page.style.removeProperty(name);
  if (complete) for (const { name, value } of colors) page.style.setProperty(name, value);
}

function keepClear(page: HTMLElement, insets: unknown) {
  const given = isRecord(insets) ? insets : {};
  for (const edge of EDGES) {
    const inset = given[edge];
    page.style.setProperty(
      `--safe-${edge}`,
      `${typeof inset === 'number' && inset > 0 ? inset : 0}px`,
    );
  }
}

export function wearHostLook(page: HTMLElement, context: HostContext) {
  const theme = context.theme === 'dark' ? 'dark' : 'light';
  page.dataset.theme = theme;
  page.style.colorScheme = theme;
  wearColors(page, isRecord(context.styles) ? context.styles.variables : null);
  keepClear(page, context.safeAreaInsets);
}
