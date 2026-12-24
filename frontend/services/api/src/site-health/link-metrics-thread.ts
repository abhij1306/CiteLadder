import { parentPort } from 'node:worker_threads';
import type { CompactLinks } from './link-compact.ts';
import { encodedLinkMetrics } from './link-graph.ts';

parentPort?.once('message', ({ links, homeUrl }: { links: CompactLinks; homeUrl: string }) => {
  const chunks = encodedLinkMetrics(links, homeUrl);
  parentPort?.postMessage(
    chunks,
    chunks.map((chunk) => chunk.buffer),
  );
});
