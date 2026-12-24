import { constants, gunzipSync, gzipSync } from 'node:zlib';

import { policy } from '../config.ts';
import { chunksOf } from '../lists.ts';
import type { CatalogItem } from './catalog-rows.ts';
import type { CatalogOutline } from './catalog-sources.ts';
import { searchedKeys } from './import-products.ts';

const fast = { level: constants.Z_BEST_SPEED };

export class HeldCatalog {
  readonly outlines: CatalogOutline[] = [];
  readonly searched = new Set<string>();
  private readonly packed: Buffer[] = [];

  add(items: readonly CatalogItem[]) {
    for (const item of items) {
      this.outlines.push(
        item.kind === 'item' ? { kind: 'item', paths: item.paths } : { kind: 'rejected' },
      );
      if (item.kind === 'item') for (const key of searchedKeys(item.values)) this.searched.add(key);
    }
    for (const batch of chunksOf(items, policy.commerce.import_write_rows))
      this.packed.push(gzipSync(JSON.stringify(batch), fast));
  }

  *batches(): Generator<CatalogItem[]> {
    for (const batch of this.packed) yield JSON.parse(gunzipSync(batch).toString('utf8'));
  }
}
