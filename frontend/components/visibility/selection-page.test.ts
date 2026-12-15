import { describe, expect, it } from 'vite-plus/test';

import { selectionPageFilterBar, selectionPageState } from './selection-page';

const queries = (audits: { isLoading?: boolean; isError?: boolean }, hasRuns: boolean) =>
  ({ auditsQuery: { isLoading: false, isError: false, ...audits }, hasRuns }) as never;

describe('selectionPageState', () => {
  it.each([
    ['loading', queries({ isLoading: true }, false), 'loading'],
    ['a failed first read', queries({ isError: true }, false), 'error'],
    ['a failed refetch over cached runs keeps the data', queries({ isError: true }, true), null],
    ['no runs', queries({}, false), 'empty'],
    ['runs', queries({}, true), null],
  ])('%s', (_, input, expected) => {
    expect(selectionPageState(input)).toBe(expected);
  });
});

describe('selectionPageFilterBar', () => {
  const filters = [{ id: 'engine' }] as never;
  it.each([
    ['loading', 'loading', { filters }],
    ['empty', 'empty', { filters }],
    ['loaded', null, { filters }],
    ['error', 'error', undefined],
  ] as const)('%s', (_, state, expected) => {
    expect(selectionPageFilterBar(state, filters)).toEqual(expected);
  });
});
