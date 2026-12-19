import type { AnalyticsKinds } from '../queue/executor.ts';
import { answerPerception, compensatePerception } from './executor.ts';
import { compensateFactVerification, factVerification } from './fact-verification.ts';

export const perceptionKinds = {
  answer_perception: {
    run: answerPerception(),
    compensate: compensatePerception,
    parallelPerProject: true,
  },
  fact_verification: {
    run: factVerification(),
    compensate: compensateFactVerification,
    parallelPerProject: true,
  },
} as const satisfies AnalyticsKinds;
