import { parentPort } from 'node:worker_threads';
import { readCatalogFile, type CatalogInput, type StoreNamesInput } from './catalog-sources.ts';

parentPort?.once('message', (input: CatalogInput | StoreNamesInput) =>
  parentPort?.postMessage(readCatalogFile(input)),
);
