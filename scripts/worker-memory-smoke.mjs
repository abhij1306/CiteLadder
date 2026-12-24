const source = new URL('src/', `file://${process.cwd()}/`);
process.env.SITE_HEALTH_INTERPRETATION_WORKER_MAX_OLD_GENERATION_MB = '64';
const { computeOffThread } = await import(new URL('workers/compute-thread.ts', source).href);
const { interpretationLimit, readPageDocumentAsync } = await import(
  new URL('site-health/analysis/off-thread.ts', source).href
);

const allocate = `
  import { parentPort } from 'node:worker_threads';
  parentPort.once('message', (megabytes) => {
    const kept = [];
    while (kept.length < megabytes) kept.push(new Array(131072).fill(kept.length));
    parentPort.postMessage('finished');
  });`;
const allocated = (megabytes) =>
  computeOffThread(new URL(`data:text/javascript,${encodeURIComponent(allocate)}`), megabytes, {
    memoryMb: 64,
    timeoutMs: 30_000,
  }).catch((error) => error.name);
const read = (paragraphs) =>
  readPageDocumentAsync(
    Buffer.from(`<main><p>Text</p>${'<p a b c d>'.repeat(paragraphs)}</main>`),
    {
      finalUrl: 'https://example.test/',
    },
  ).then(
    (reading) => reading.kind,
    (error) => interpretationLimit(error) ?? error.name,
  );

const [compute, interpretation] = await Promise.all([
  Promise.all([allocated(8), allocated(200)]),
  Promise.all([read(1), read(75_000)]),
]);
const outcome = { compute, interpretation };
const expected = {
  compute: ['finished', 'WorkerMemoryLimitError'],
  interpretation: ['document', 'out_of_memory'],
};
console.log(JSON.stringify(outcome));
process.exit(JSON.stringify(outcome) === JSON.stringify(expected) ? 0 : 1);
