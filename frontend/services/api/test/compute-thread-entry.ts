import { parentPort } from 'node:worker_threads';

const kept: number[][] = [];
parentPort?.once('message', (input: string) => {
  if (input !== 'grow') return parentPort?.postMessage(input);
  for (;;) kept.push(Array.from({ length: 1_000_000 }, (_, index) => index));
});
