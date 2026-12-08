import {
  promptBulkDeleteRequestSchema,
  promptBulkTopicRequestSchema,
} from '@citeladder/contracts/prompt-requests';
import { z } from 'zod';

import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import { acquireProjectLock } from './locks.ts';
import { deleteScopedPrompts, refilePrompts, scopedPrompts, topicText } from './prompts.ts';

const P = policy.prompts;
const ids = promptBulkDeleteRequestSchema.shape.prompt_ids.max(P.bulk_prompts_max);

export const promptBulkDelete = promptBulkDeleteRequestSchema.extend({ prompt_ids: ids });
export const promptBulkTopic = promptBulkTopicRequestSchema.extend({ prompt_ids: ids });

export async function assignPromptTopic(
  db: Database,
  scope: ProjectScope,
  input: z.infer<typeof promptBulkTopic>,
): Promise<{ count: number }> {
  const promptIds = [...new Set(input.prompt_ids)];
  return inTransaction(db, async (trx) => {
    await acquireProjectLock(trx, scope.projectId);
    await scopedPrompts(trx, scope, promptIds);
    if (input.topic_id !== null) await topicText(trx, scope, input.topic_id);
    await refilePrompts(trx, scope, { promptIds, topicId: input.topic_id });
    return { count: promptIds.length };
  });
}

export async function deletePrompts(
  db: Database,
  scope: ProjectScope,
  input: z.infer<typeof promptBulkDelete>,
): Promise<{ count: number }> {
  const promptIds = [...new Set(input.prompt_ids)];
  return inTransaction(db, async (trx) => {
    await acquireProjectLock(trx, scope.projectId);
    await scopedPrompts(trx, scope, promptIds);
    if ((await deleteScopedPrompts(trx, scope, promptIds)) !== promptIds.length)
      throw new ApiError(404, 'Prompt(s) not found in this project');
    return { count: promptIds.length };
  });
}
