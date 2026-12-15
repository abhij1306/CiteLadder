import { downloadCsv } from '@/lib/csv/download';
import { saveBlob } from '@/lib/download';
import { CATALOG_TEMPLATE_COLUMNS } from '@citeladder/contracts/commerce-requests';
import type { CatalogCategoryProposal } from '@citeladder/contracts/commerce-suite';

export type CatalogSample = {
  filename: string;
  label: string;
  delimiter: 'comma' | 'tab';
  columns: readonly string[];
  rows: readonly (readonly string[])[];
};

const EXAMPLE: Record<(typeof CATALOG_TEMPLATE_COLUMNS)[number], string> = {
  title: 'Trail Runner',
  brand: 'Your brand',
  description: 'Light trail running shoe',
  price: '120.00',
  currency: 'USD',
  link: 'https://www.example.com/products/trail-runner',
  image_link: 'https://www.example.com/images/trail-runner.jpg',
  category: 'Footwear > Running',
  sku: 'TR-001',
  gtin: '',
};

export const CATALOG_SAMPLE: CatalogSample = {
  filename: 'catalog-sample.csv',
  label: 'Download sample CSV',
  delimiter: 'comma',
  columns: CATALOG_TEMPLATE_COLUMNS,
  rows: [CATALOG_TEMPLATE_COLUMNS.map((column) => EXAMPLE[column])],
};

export const MERCHANT_FEED_SAMPLE: CatalogSample = {
  filename: 'merchant-center-feed-sample.tsv',
  label: 'Download sample feed',
  delimiter: 'tab',
  columns: [
    'id',
    'title',
    'description',
    'link',
    'image_link',
    'availability',
    'price',
    'condition',
    'brand',
    'gtin',
    'mpn',
    'google_product_category',
    'product_type',
    'item_group_id',
  ],
  rows: [
    [
      'TR-001-42',
      'Trail Runner 42',
      'Light trail running shoe with a grippy outsole',
      'https://www.example.com/products/trail-runner?size=42',
      'https://www.example.com/images/trail-runner.jpg',
      'in_stock',
      '120.00 USD',
      'new',
      'Your brand',
      '00012345600012',
      'TR001-42',
      'Apparel & Accessories > Shoes',
      'Footwear > Running',
      'TR-001',
    ],
    [
      'TR-001-43',
      'Trail Runner 43',
      'Light trail running shoe with a grippy outsole',
      'https://www.example.com/products/trail-runner?size=43',
      'https://www.example.com/images/trail-runner.jpg',
      'in_stock',
      '120.00 USD',
      'new',
      'Your brand',
      '00012345600029',
      'TR001-43',
      'Apparel & Accessories > Shoes',
      'Footwear > Running',
      'TR-001',
    ],
    [
      'RS-002',
      'Running Socks',
      'Cushioned running socks',
      'https://www.example.com/products/running-socks',
      'https://www.example.com/images/running-socks.jpg',
      'in_stock',
      '12.00 USD',
      'new',
      'Your brand',
      '00012345600036',
      'RS002',
      'Apparel & Accessories > Clothing > Underwear & Socks',
      'Footwear > Accessories',
      '',
    ],
  ],
};

export function downloadSample(sample: CatalogSample): void {
  if (sample.delimiter === 'comma')
    return downloadCsv(sample.filename, sample.columns, sample.rows);
  const text = [sample.columns, ...sample.rows].map((row) => row.join('\t')).join('\n');
  saveBlob(new Blob([text], { type: 'text/tab-separated-values;charset=utf-8' }), sample.filename);
}

export function leftOutCategories(
  tree: readonly CatalogCategoryProposal[],
  unticked: ReadonlySet<string>,
): Set<string> {
  const parents = new Map(tree.map((node) => [node.key, node.parent_key]));
  const out = new Set<string>();
  for (const node of tree) {
    const seen = new Set<string>();
    for (let key: string | null = node.key; key && !seen.has(key); key = parents.get(key) ?? null) {
      seen.add(key);
      if (unticked.has(key)) {
        out.add(node.key);
        break;
      }
    }
  }
  return out;
}
