import { parentPort } from 'node:worker_threads';
import { planLinks, type LinkPlanInput } from './internal-link-candidates.ts';

parentPort?.once('message', (input: LinkPlanInput) => parentPort?.postMessage(planLinks(input)));
