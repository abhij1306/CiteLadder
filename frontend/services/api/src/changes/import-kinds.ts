import { z } from 'zod';
import { catalogImportRequestSchema } from '@citeladder/contracts/commerce-requests';
import {
  activeProductLimit,
  CATALOG_FILE_TOO_LARGE,
  CATALOG_FULL,
} from '../commerce/catalog-full.ts';
import { catalogItemsAsync } from '../commerce/catalog-read.ts';
import { applyImport, stageImport } from '../commerce/import.ts';
import { importNewPrompts, PROMPTS_WRITE } from '../commands/prompts.ts';
import { policy } from '../config.ts';
import { ApiError } from '../errors.ts';
import { brandFactImport, importBrandFacts } from '../projects/brand-facts.ts';
import { unmatchedPrompts } from '../prompts/binding.ts';
import { promptImport } from '../prompts/prompts.ts';
import { changeKind, MEMBER_RUN, MEMBER_WRITE, plural, rowsOf, words } from './kind.ts';
import { ChangedProducts, importedRows, importOutcomes } from './catalog-preview.ts';
import { describedPrompt, promptSetName } from './prompt-kinds.ts';

const promptsPayload = z.strictObject({
  prompt_set_id: z.uuid(),
  prompts: promptImport.shape.prompts.min(1),
});

const [csvSource, merchantSource] = catalogImportRequestSchema.options;
const catalogPayload = z
  .discriminatedUnion('source', [csvSource, merchantSource])
  .refine((body) => Buffer.byteLength(body.content, 'utf8') <= policy.commerce.import_max_bytes, {
    message: CATALOG_FILE_TOO_LARGE,
    path: ['content'],
  });

function nothingImported(): never {
  throw new ApiError(422, 'Every row is already there or invalid, so nothing would be imported');
}

function catalogFull(): never {
  throw new ApiError(
    422,
    `The catalog is full at ${activeProductLimit()}, so nothing would be imported`,
  );
}

function tooManyChanges(): never {
  throw new ApiError(
    422,
    'This file changes more products or variants than one card can show. Split it into smaller files, or import it on the Products page',
  );
}

const countRow = (label: string, count: number) =>
  count > 0 ? [{ label, value: String(count) }] : [];

export const importKinds = {
  import_prompts: changeKind({
    permission: PROMPTS_WRITE,
    purpose:
      'import prompts the person gave in a file or pasted text into a prompt set; rows already tracked are skipped',
    payload: promptsPayload,
    async execute(trx, _config, actor, change, payload) {
      const body = { prompts: payload.prompts };
      const imported = await importNewPrompts(trx, actor, {
        projectId: change.projectId,
        promptSetId: payload.prompt_set_id,
        bytes: Buffer.byteLength(JSON.stringify(body), 'utf8'),
        read: () => Promise.resolve(body),
      });
      const created = imported.map((row) => row.text);
      const empty = payload.prompts.filter((row) => !row.text).length;
      return {
        summary: `Imported ${plural(created.length, 'prompt')}.`,
        created,
        empty,
        skipped: payload.prompts.length - created.length - empty,
      };
    },
    async preview(context, payload, rehearse) {
      const unmatched = new Set(
        (await unmatchedPrompts(context.db, context, payload.prompts)).flatMap(
          (index) => payload.prompts[index]?.text ?? [],
        ),
      );
      const { created, empty, skipped } = await rehearse();
      if (!created.length) nothingImported();
      const given = new Map(payload.prompts.toReversed().map((row) => [row.text, row]));
      const shown = (text: string) => describedPrompt(given.get(text) ?? { text });
      const flagged = created
        .filter((text) => unmatched.has(text))
        .map((text) => ({ label: 'Prompt', value: shown(text), flagged: true }));
      return {
        title: `Import ${plural(created.length, 'prompt')}`,
        rows: [
          { label: 'Prompt set', value: await promptSetName(context, payload.prompt_set_id) },
          { label: 'Rows given', value: String(payload.prompts.length) },
          ...countRow('Skipped, already tracked or repeated', skipped),
          ...countRow('Skipped, no prompt text', empty),
          ...flagged,
          ...rowsOf('Prompt', created.filter((text) => !unmatched.has(text)).map(shown)),
        ],
        spend: null,
        opens: null,
      };
    },
  }),
  import_brand_facts: changeKind({
    permission: MEMBER_WRITE,
    purpose:
      'import company facts for fact checking from what the person gave; they land as drafts the person reviews, and duplicates are skipped',
    payload: brandFactImport,
    async execute(trx, _config, actor, change, payload) {
      const { rows } = await importBrandFacts(
        trx,
        { workspaceId: actor.workspaceId, projectId: change.projectId },
        actor.userId,
        payload,
      );
      const created = rows.filter((row) => row.kind === 'created').length;
      return {
        summary: `Imported ${plural(created, 'fact')} as drafts.`,
        created,
        duplicates: rows.filter((row) => row.kind === 'duplicate').length,
        invalid: rows.flatMap((row) =>
          row.kind === 'invalid' ? [`Row ${row.index + 1}: ${row.message}`] : [],
        ),
        facts: rows.flatMap((row) => {
          const fact = row.kind === 'created' ? payload.rows[row.index] : undefined;
          if (!fact) return [];
          const source = fact.source_url ? `; source: ${fact.source_url}` : '';
          return [`${fact.statement} (${words(fact.topic.toLowerCase())}${source})`];
        }),
      };
    },
    async preview(_context, payload, rehearse) {
      const { created, duplicates, invalid, facts } = await rehearse();
      if (!created) nothingImported();
      return {
        title: `Import ${plural(created, 'fact')} as drafts`,
        rows: [
          { label: 'Rows given', value: String(payload.rows.length) },
          ...countRow('Skipped, already a fact', duplicates),
          ...countRow('Rejected', invalid.length),
          ...rowsOf('Rejected row', invalid),
          ...rowsOf('Fact', facts),
        ],
        spend: null,
        opens: null,
      };
    },
  }),
  import_catalog: changeKind({
    permission: MEMBER_RUN,
    purpose:
      'import products into the catalog from a CSV you write in the catalog template columns (title, brand, description, price, currency, link, image_link, category, sku, gtin; title and brand required), or a Merchant Center feed the person gave as is',
    payload: catalogPayload,
    readAhead: async ({ source, content }) => ({
      catalog: await catalogItemsAsync({ format: source, content }),
    }),
    async execute(trx, _config, actor, change, payload) {
      const { catalog } = change;
      if (!catalog) throw new Error('The catalog must be read before its import');
      const scope = { workspaceId: actor.workspaceId, projectId: change.projectId };
      const staged = await stageImport(trx, scope, {
        format: payload.source,
        content: payload.content,
        label: payload.filename,
        items: catalog.outlines,
      });
      if (staged.result)
        throw new ApiError(409, 'This exact file was already imported into the catalog');
      const changed = new ChangedProducts();
      const result = await applyImport(
        trx,
        scope,
        { importId: staged.import_id, format: payload.source, catalog },
        [],
        changed,
      );
      return {
        summary: `Imported the catalog: ${result.created} new, ${result.updated} updated, ${result.rejected} rejected.`,
        result,
        categoriesLeftOut: staged.categories_left_out ?? 0,
        changed,
      };
    },
    async preview(context, payload, rehearse) {
      const { result, categoriesLeftOut, changed } = await rehearse();
      const outcomes = await importOutcomes(context.db, context, result.import_id);
      if (!result.created && !result.updated) {
        if (outcomes.some((row) => row.error_code === CATALOG_FULL)) catalogFull();
        nothingImported();
      }
      if (changed.tooMany) tooManyChanges();
      return {
        title: `Import ${plural(result.created + result.updated, 'product')} into the catalog`,
        rows: [
          { label: 'File', value: payload.filename },
          { label: 'Format', value: words(payload.source) },
          ...countRow('New', result.created),
          ...countRow('Updated', result.updated),
          ...countRow('Unchanged', result.unchanged),
          ...countRow('Rejected', result.rejected),
          ...countRow('Smallest categories left out, the project is full', categoriesLeftOut),
          ...rowsOf(
            'Rejected row',
            outcomes
              .filter((row) => row.status === 'rejected')
              .map((row) => `Row ${row.row_number}: ${row.detail}`),
          ),
          ...(await importedRows(context.db, context, { changed, outcomes })),
        ],
        spend: null,
        opens: null,
      };
    },
  }),
};
