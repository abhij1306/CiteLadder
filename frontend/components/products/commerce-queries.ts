import type { UseQueryResult } from '@tanstack/react-query';

import type { commerceApi } from '@/lib/api/commerce';

type Read<K extends 'catalog' | 'competitors' | 'buyerPrompts'> = UseQueryResult<
  Awaited<ReturnType<(typeof commerceApi)[K]>>
>;

export type CommerceQueries = Readonly<{
  catalog: Read<'catalog'>;
  competitors: Read<'competitors'>;
  buyerPrompts: Read<'buyerPrompts'>;
}>;
