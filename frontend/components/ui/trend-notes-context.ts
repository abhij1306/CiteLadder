import { createContext, useContext } from 'react';

import type { TrendEvent } from '@/components/ui/series-data';

export type TrendNotes =
  | Readonly<{ kind: 'not-applicable' }>
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'ready'; events: readonly TrendEvent[] }>;

const NOT_APPLICABLE: TrendNotes = { kind: 'not-applicable' };
const NO_EVENTS: readonly TrendEvent[] = [];

const useNoNotes = (): TrendNotes => NOT_APPLICABLE;

export const TrendNotesContext = createContext<() => TrendNotes>(useNoNotes);

export function useTrendNotes(): readonly TrendEvent[] {
  const useNotes = useContext(TrendNotesContext);
  const notes = useNotes();
  switch (notes.kind) {
    case 'ready':
      return notes.events;
    case 'loading':
    case 'unavailable':
    case 'not-applicable':
      return NO_EVENTS;
    default: {
      const unreachable: never = notes;
      return unreachable;
    }
  }
}
