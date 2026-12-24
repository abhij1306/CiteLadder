import { parentPort } from 'node:worker_threads';
import { renderDraft, type DraftedPdf } from './pdf-draft.ts';

parentPort?.once('message', async (drafted: DraftedPdf) =>
  parentPort?.postMessage(await renderDraft(drafted)),
);
