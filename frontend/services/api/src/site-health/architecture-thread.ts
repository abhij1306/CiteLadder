import { parentPort } from 'node:worker_threads';
import { architectureOf, type ArchitectureBuild } from './architecture-rules.ts';

parentPort?.once('message', (input: ArchitectureBuild) => {
  parentPort?.postMessage(architectureOf(input));
});
