import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { afterAll } from 'vitest';

import { testedAnswers } from '../src/routes/response-contract.ts';

const directory = process.env.API_ANSWERS_DIR;
if (directory) {
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${process.env.VITEST_POOL_ID ?? '1'}.jsonl`);
  const record = (answer: unknown) => appendFileSync(file, `${JSON.stringify(answer)}\n`);
  testedAnswers.subscribe(record);
  afterAll(() => testedAnswers.unsubscribe(record));
}
