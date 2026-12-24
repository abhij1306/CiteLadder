import { parentPort } from 'node:worker_threads';

let kept: unknown[] = [];
parentPort?.once('message', (input: string) => {
  if (input === 'wait') return setInterval(() => undefined, 1000);
  if (input !== 'grow') return parentPort?.postMessage(input);
  for (;;) kept = [kept, Array.from({ length: 1_000_000 }, (_, index) => index)];
});
