import { randomUUID } from 'node:crypto';

import { ProviderError } from '../providers/errors.ts';
import type { Answer } from './contracts.ts';

type PaidReply = Pick<Answer, 'normalized_usage' | 'latency_ms'>;

export class UnusableAnswer extends ProviderError {
  readonly reply: PaidReply;
  readonly callId: string;
  constructor(
    reply: PaidReply,
    reason: Pick<ProviderError, 'code' | 'retryable'> & {
      retryAfterSeconds?: number | undefined;
      callId?: string;
    },
  ) {
    super(reason.code, reason.retryable, reason.retryAfterSeconds);
    this.reply = reply;
    this.callId = reason.callId ?? randomUUID();
  }
}
