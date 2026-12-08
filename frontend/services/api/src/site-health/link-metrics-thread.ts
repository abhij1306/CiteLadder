import { parentPort } from 'node:worker_threads';
import { buildLinkMetrics, type LinkPage } from './link-graph.ts';

parentPort?.once('message', ({ pages, homeUrl }: { pages: LinkPage[]; homeUrl: string }) => {
  parentPort?.postMessage(buildLinkMetrics(pages, homeUrl));
});
