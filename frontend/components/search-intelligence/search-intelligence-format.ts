import { formatAmount, formatDisplayDate, formatWindowDate } from '@/lib/format';

const numberFormats = new Map<number, Intl.NumberFormat>();

function providerNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean')
    return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

export function searchAmount(value: unknown, currency: string | null): string | null {
  const number = providerNumber(value);
  return number === null ? null : formatAmount(number, currency);
}

export function searchNumber(value: unknown, maximumFractionDigits = 0): string | null {
  const number = providerNumber(value);
  if (number === null) return null;
  let format = numberFormats.get(maximumFractionDigits);
  if (!format) {
    format = new Intl.NumberFormat('en', { maximumFractionDigits });
    numberFormats.set(maximumFractionDigits, format);
  }
  return format.format(number);
}

type RunCost = {
  confirmed_at: string | null;
  estimated_cost_usd: string | null;
  provider_reported_cost_usd: string | null;
};

/** The analysis's estimate at the DataForSEO price, billed to the workspace's own account. */
export function runEstimate(run: RunCost): string {
  return '$' + estimateUsd(run.estimated_cost_usd ?? '0');
}

export function reportedCost(run: RunCost): string {
  if (!run.confirmed_at) return 'Not charged';
  if (run.provider_reported_cost_usd === null) return 'Unresolved';
  return '$' + (searchNumber(run.provider_reported_cost_usd, 6) ?? run.provider_reported_cost_usd);
}

export function estimateUsd(value: string): string {
  if (!/^\d+(\.\d+)?$/u.test(value)) {
    const number = Number(value);
    return Number.isFinite(number) ? (Math.ceil(number * 10000) / 10000).toFixed(4) : value;
  }
  const [whole = '0', fraction = ''] = value.split('.');
  const units = BigInt(whole) * 10000n + BigInt((fraction + '0000').slice(0, 4));
  const rounded = units + (/[1-9]/.test(fraction.slice(4)) ? 1n : 0n);
  return `${rounded / 10000n}.${String(rounded % 10000n).padStart(4, '0')}`;
}

type SavedCount = { provider_total: number | null; unique_rows_saved: number };

const savedOfTotal = ({ provider_total, unique_rows_saved }: SavedCount) =>
  provider_total !== null && unique_rows_saved < provider_total
    ? `${searchNumber(unique_rows_saved)} of ${searchNumber(provider_total)}`
    : null;

export function datasetCount(dataset: SavedCount | undefined): string {
  if (!dataset) return 'Not fetched';
  if (dataset.provider_total !== null)
    return savedOfTotal(dataset) ?? searchNumber(dataset.provider_total) ?? '';
  return dataset.unique_rows_saved
    ? `${searchNumber(dataset.unique_rows_saved)} saved`
    : 'No results';
}

export function comparedAgainst(compared: unknown, total: unknown): string | null {
  const saved = searchNumber(compared);
  if (saved === null) return null;
  const available = searchNumber(total);
  const against = available === null || available === saved ? saved : `${saved} of ${available}`;
  return `Against ${against} referring domains`;
}

export function datasetCoverage(
  dataset: SavedCount & {
    dataset_kind: string;
    truncated: boolean;
    summary: Readonly<Record<string, unknown>>;
  },
): string | null {
  if (dataset.dataset_kind === 'citation_matches')
    return comparedAgainst(
      dataset.summary.referring_domains_compared,
      dataset.summary.referring_domains_total,
    );
  const fewer = savedOfTotal(dataset);
  if (fewer) return `${fewer} saved`;
  return dataset.truncated && dataset.provider_total === null ? 'Truncated' : null;
}

export const referringLists = <T extends { dataset_kind: string; unique_rows_saved: number }>(
  datasets: readonly T[],
) =>
  datasets.filter(
    (dataset) => dataset.dataset_kind === 'referring_domains' && dataset.unique_rows_saved > 0,
  );

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

export function searchDate(value: string, timeZone: string): string | null {
  if (DATE_ONLY.test(value)) return formatWindowDate(value);
  return Number.isNaN(Date.parse(value)) ? null : formatDisplayDate(value, timeZone);
}
