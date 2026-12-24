import { parentPort } from 'node:worker_threads';
import { analyzePage } from './analyze-page.ts';
import {
  parseSitemap,
  SitemapParseError,
  SitemapTooLargeError,
} from '../../web-evidence/sitemaps.ts';
import { readCatalogFile, shopifyProductCount } from '../../commerce/catalog-sources.ts';
import { extractPage } from '../../projects/html-evidence.ts';
import { assessPage } from '../../source-pages/assessment.ts';
import { extractSourcePage } from '../../source-pages/extract.ts';
import { MarkupLimitError } from '../../web-evidence/html.ts';
import { crawlerPolicies } from '../crawler-policy.ts';
import { extractPageFacts } from './facts.ts';
import { limits } from './policy.ts';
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

function sourcePage(input: Extract<Interpretation, { kind: 'source_page' }>) {
  const extracted = extractSourcePage(Buffer.from(input.body), input.charset);
  return { extracted, assessment: assessPage(extracted, input.configuration) };
}

async function pageDocument(input: Extract<Interpretation, { kind: 'page_document' }>) {
  const { readPageDocument } = await import('../../page-documents/markdown.ts');
  return readPageDocument(Buffer.from(input.body), input.page);
}

function pageFacts(input: Extract<Interpretation, { kind: 'extract' }>) {
  const facts = extractPageFacts(Buffer.from(input.body), input.delivery, input.settings);
  if (JSON.stringify(facts).length > limits.facts_max_chars) throw new MarkupLimitError();
  return facts;
}

function interpret(input: Interpretation) {
  switch (input.kind) {
    case 'extract':
      return pageFacts(input);
    case 'analyze':
      return analyzePage(input.facts, input.context);
    case 'sitemap':
      return sitemap(input);
    case 'page_evidence':
      return extractPage(Buffer.from(input.body), input.url);
    case 'page_document':
      return pageDocument(input);
    case 'source_page':
      return sourcePage(input);
    case 'catalog':
      return readCatalogFile(input);
    case 'shopify_page':
      return shopifyProductCount(input.body);
    case 'crawler_policies':
      return crawlerPolicies(input.sample);
    default:
      return input satisfies never;
  }
}

async function answer({ id, input }: { id: number; input: Interpretation }) {
  try {
    const result = await interpret(input);
    parentPort!.postMessage({ id, result });
  } catch (error) {
    parentPort!.postMessage({
      id,
      overLimit: error instanceof MarkupLimitError,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  }
}

parentPort!.on('message', (job: { id: number; input: Interpretation }) => {
  void answer(job);
});
