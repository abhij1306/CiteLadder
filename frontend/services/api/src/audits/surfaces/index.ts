import { providerPolicy, surfaceKindOf } from '../../providers/config.ts';
import type { SurfaceAdapter } from './adapter.ts';
import { cloroAdapter } from './cloro.ts';
import { llmSurface } from './llm.ts';
import { llmScraperAdapter } from './llm-scraper.ts';
import { searchAiAdapter } from './search-ai.ts';

const adapters = {
  llm: llmSurface,
  search_ai: searchAiAdapter,
  llm_scraper: llmScraperAdapter,
} satisfies Record<NonNullable<ReturnType<typeof surfaceKindOf>>, SurfaceAdapter>;

const routes: Record<string, { transport_provider: string } | undefined> = providerPolicy.routes;

export const surfaceAdapter = (logicalEngine: string): SurfaceAdapter =>
  routes[logicalEngine]?.transport_provider === 'cloro'
    ? cloroAdapter
    : adapters[surfaceKindOf(logicalEngine) ?? 'llm'];
