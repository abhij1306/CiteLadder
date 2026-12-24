import { Notice } from '@/components/ui/notice';

export function CatalogLeftOutNotice({ run }: Readonly<{ run: 'This run' | 'The latest run' }>) {
  return (
    <Notice tone="warning">
      {run} was made without your product catalog, so its answers were not matched with your
      products. The names, page addresses and category links of the catalog are more than one run
      can hold. Archive products or take them out of categories, then start a new run.
    </Notice>
  );
}
