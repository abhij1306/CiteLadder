import { rankHistory, rankTracking } from '../rank-tracking/reads.ts';
import { mcpPolicy } from './config.ts';
import { decodeCursor, encodeCursor, pagination, unavailable } from './data.ts';
import { McpInputError, type Evidence, type ProjectRead } from './types.ts';

type Args = { keyword_id?: string | null; cursor?: string | null; limit?: number | null };

function offsetOf(cursor: string | null | undefined) {
  if (!cursor) return 0;
  const [key, at] = decodeCursor(cursor, 2);
  const offset = Number(at);
  if (key !== 'rank_keywords' || !Number.isSafeInteger(offset) || offset < 0)
    throw new McpInputError('cursor is invalid');
  return offset;
}

export async function rankTrackingRead({ db, scope }: ProjectRead, args: Args): Promise<Evidence> {
  if (args.keyword_id) {
    const history = await rankHistory(db, { ...scope, keywordId: args.keyword_id });
    return { state: 'available', ...history };
  }
  const tracking = await rankTracking(db, scope);
  if (!tracking.keywords.length) return unavailable('no_tracked_keywords');
  const offset = offsetOf(args.cursor);
  const count = args.limit ?? mcpPolicy.default_list_limit;
  const items = tracking.keywords.slice(offset, offset + count);
  const more = tracking.keywords.length > offset + count;
  return {
    state: 'available',
    summary: tracking.summary,
    trend: tracking.trend,
    top_position: tracking.top_position,
    schedule: tracking.schedule,
    running: tracking.running,
    items,
    pagination: pagination(
      items,
      more ? encodeCursor('rank_keywords', offset + count) : null,
      tracking.keywords.length,
    ),
  };
}
