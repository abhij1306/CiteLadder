import { parentPort } from 'node:worker_threads';
import { analyzePage } from './analyze-page.ts';
import {
  parseSitemap,
  SitemapParseError,
  SitemapTooLargeError,
} from '../../web-evidence/sitemaps.ts';
import { extractPage } from '../../projects/html-evidence.ts';
import { extractPageFacts } from './facts.ts';
import type { Interpretation, SitemapParse } from './off-thread.ts';

function sitemap(input: Extract<Interpretation, { kind: 'sitemap' }>): SitemapParse {
  try {
    return {
      kind: 'parsed',
      document: parseSitemap(Buffer.from(input.body), input.contentType, input.limits),
    };
  } catch (error) {
    if (error instanceof SitemapTooLargeError) return { kind: 'too_large', reason: error.message };
    if (error instanceof SitemapParseError) return { kind: 'invalid', reason: error.message };
    throw error;
  }
}

function interpret(input: Interpretation) {
  if (input.kind === 'analyze') return analyzePage(input.facts, input.context);
  if (input.kind === 'sitemap') return sitemap(input);
  const body = Buffer.from(input.body);
  if (input.kind === 'page_icons') return extractPage(body, input.url).icons;
  return extractPageFacts(body, input.delivery, input.settings);
}

parentPort!.on('message', ({ id, input }: { id: number; input: Interpretation }) => {
  try {
    const result = interpret(input);
    parentPort!.postMessage({ id, result });
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  }
});
