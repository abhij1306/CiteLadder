import {
  RANK_KEYWORD_MAX_CHARS,
  RANK_KEYWORDS_PER_REQUEST,
} from '@citeladder/contracts/rank-tracking';
import { logicalEngineSchema } from '@citeladder/contracts/providers';
import { z } from 'zod';
import value from './rank-tracking.json' with { type: 'json' };
import { ConfigError } from './config-error.ts';

const positive = z.int().positive();

const schema = z.strictObject({
  audit_scope: z.literal('rank'),
  cohort: z.literal('rank'),
  engine: logicalEngineSchema,
  task_kind: z.literal('rank_tracking_checks'),
  parser_version: z.string().trim().min(1).max(64),
  unresolved_sources_version: z.string().trim().min(1).max(64),
  serp_depth: positive.max(100),
  top_position: positive,
  max_keywords: positive,
  history_days: positive,
  history_max_checks: positive,
  trend_days: positive,
  derive_batch_size: positive,
  task_max_attempts: positive,
  lease_ttl_seconds: positive,
  max_hits_per_refresh: positive,
  csv_header: z.string().trim().min(1),
});

function loadRankTracking(input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ConfigError('Invalid rank tracking configuration: ' + result.error.message);
  const config = result.data;
  if (config.top_position > config.serp_depth)
    throw new ConfigError('Rank tracking top_position exceeds serp_depth');
  if (config.max_keywords > RANK_KEYWORDS_PER_REQUEST)
    throw new ConfigError('Rank tracking max_keywords exceeds the request limit');
  return { ...config, keyword_max_chars: RANK_KEYWORD_MAX_CHARS };
}

export const rankTracking = loadRankTracking(value);
