import { parentPort } from 'node:worker_threads';
import type { CompactLinks } from './link-compact.ts';
import { encodedLinkMetrics } from './link-graph.ts';

parentPort?.once('message', ({ links, homeUrl }: { links: CompactLinks; homeUrl: string }) => {
  const bytes = encodedLinkMetrics(links, homeUrl);
  parentPort?.postMessage(bytes, [bytes.buffer]);
});
