import { useSourceStep } from '@/components/integrations/data-sources';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { formatCount } from '@/lib/format';
import { useProjectScope } from '@/lib/project/active-project-scope';
import type {
  CommerceMerchantCenter,
  CommerceProductDetail,
} from '@citeladder/contracts/commerce-suite';

type Listed = Extract<CommerceMerchantCenter, { kind: 'listed' }>;
type Synced = Exclude<CommerceMerchantCenter, { kind: 'not_synced' }>;
type Offer = Listed['offers'][number];

const SEVERITY_LABELS = {
  disapproved: 'Disapproved',
  demoted: 'Demoted',
  not_impacted: 'Not impacted',
  unspecified: 'Unspecified',
} as const satisfies Record<Offer['issues'][number]['severity'], string>;

const STATUS_COLUMNS: readonly DataTableColumn[] = [
  { key: 'offer', label: 'Offer', kind: 'identity' },
  { key: 'approved', label: 'Approved' },
  { key: 'pending', label: 'Pending', priority: 'low' },
  { key: 'disapproved', label: 'Disapproved' },
];

const ISSUE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'issue', label: 'Issue', kind: 'identity' },
  { key: 'severity', label: 'Severity', width: 'category' },
  { key: 'attribute', label: 'Attribute', width: 'category', priority: 'low' },
  { key: 'countries', label: 'Countries' },
];

const countries = (list: readonly string[]) => list.join(', ');

function statusRows(merchant: Synced) {
  if (merchant.kind !== 'listed') return [];
  return merchant.offers.flatMap((offer) =>
    offer.destinations.map((destination) => ({ offer: offer.offer_id, ...destination })),
  );
}

function issueRows(merchant: Synced) {
  if (merchant.kind !== 'listed') return [];
  return merchant.offers.flatMap((offer) =>
    offer.issues.map((issue) => ({ offer: offer.offer_id, ...issue })),
  );
}

function emptyMessage(merchant: Synced) {
  switch (merchant.kind) {
    case 'not_listed':
      return 'Not listed in the latest Merchant Center sync.';
    case 'listed':
      return 'No destination status reported.';
    default: {
      const exhaustive: never = merchant;
      return exhaustive;
    }
  }
}

function MerchantTables({ merchant }: Readonly<{ merchant: Synced }>) {
  const statuses = statusRows(merchant);
  const issues = issueRows(merchant);
  return (
    <>
      <DataTable
        paging={{ noun: 'destinations' }}
        title="Merchant Center"
        columns={STATUS_COLUMNS}
        state={
          statuses.length
            ? undefined
            : { kind: 'empty', inline: true, message: emptyMessage(merchant) }
        }
      >
        {statuses.map((row, index) => (
          <TableRow key={`${row.offer}-${row.reporting_context}-${index}`}>
            <TableCell>
              <TableCellLines primary={row.offer} secondary={row.reporting_context} />
            </TableCell>
            <TableCell>{countries(row.approved)}</TableCell>
            <TableCell>{countries(row.pending)}</TableCell>
            <TableCell>{countries(row.disapproved)}</TableCell>
          </TableRow>
        ))}
      </DataTable>
      {merchant.kind === 'listed' ? (
        <DataTable
          paging={{ noun: 'issues' }}
          title="Merchant Center issues"
          columns={ISSUE_COLUMNS}
          state={issues.length ? undefined : { kind: 'empty', inline: true, message: 'No issues.' }}
        >
          {issues.map((row, index) => (
            <TableRow key={`${row.offer}-${row.code}-${row.reporting_context}-${index}`}>
              <TableCell>
                <TableCellLines
                  primary={
                    row.documentation ? (
                      <TextLink
                        variant="external"
                        href={row.documentation}
                        text="inherit"
                        underline="hover"
                      >
                        {row.description || row.code}
                      </TextLink>
                    ) : (
                      row.description || row.code
                    )
                  }
                  secondary={[row.offer, row.reporting_context].filter(Boolean).join(' · ')}
                />
              </TableCell>
              <TableCell>{SEVERITY_LABELS[row.severity]}</TableCell>
              <TableCell>{row.attribute}</TableCell>
              <TableCell>{countries(row.countries)}</TableCell>
            </TableRow>
          ))}
        </DataTable>
      ) : null}
    </>
  );
}

function UnreachedProduct() {
  const { workspaceId, projectId } = useProjectScope();
  const source = useSourceStep(workspaceId, projectId, 'merchant_center');
  const partial = source?.kind === 'ready' ? source.mapping.partial_catalog : null;
  if (!partial) return null;
  return (
    <DataTable
      title="Merchant Center"
      columns={STATUS_COLUMNS}
      state={{
        kind: 'empty',
        inline: true,
        message: `Not reached: the latest sync read ${formatCount(partial.products_read)} products, then stopped at the catalog limit.`,
      }}
    />
  );
}

export function MerchantCenterPanel({ detail }: Readonly<{ detail: CommerceProductDetail }>) {
  const merchant = detail.merchant_center;
  if (!merchant) return null;
  if (merchant.kind === 'not_synced') return <UnreachedProduct />;
  return <MerchantTables merchant={merchant} />;
}
