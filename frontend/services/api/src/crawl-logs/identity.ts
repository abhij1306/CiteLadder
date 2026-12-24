import ipaddr from 'ipaddr.js';
import { crawlLogs } from '../config/crawl-logs.ts';
import type { CrawlerBot } from '../config/crawlers.ts';
import type { Selectable } from 'kysely';
import type { BotIpRangeSnapshots } from '../generated/db-schema.ts';
import { strings } from '../db/json.ts';

type IpRanges = ReadonlyMap<string, ReadonlyMap<number, ReadonlySet<string>>>;
const rangesOf = new WeakMap<object, IpRanges>();

function networkKey(address: readonly number[], prefix: number) {
  const bytes = address.slice(0, Math.ceil(prefix / 8));
  const last = bytes.pop();
  if (last !== undefined) bytes.push(last & (0xff << (bytes.length * 8 + 8 - prefix)));
  return bytes.join('.');
}

function ipRanges(snapshot: Selectable<BotIpRangeSnapshots>): IpRanges {
  const known = rangesOf.get(snapshot);
  if (known) return known;
  const ranges = new Map<string, Map<number, Set<string>>>();
  for (const cidr of strings(snapshot.cidrs)) {
    const [network, prefix] = ipaddr.parseCIDR(cidr);
    const kind = ranges.get(network.kind()) ?? new Map<number, Set<string>>();
    const networks = kind.get(prefix) ?? new Set<string>();
    networks.add(networkKey(network.toByteArray(), prefix));
    ranges.set(network.kind(), kind.set(prefix, networks));
  }
  rangesOf.set(snapshot, ranges);
  return ranges;
}

function inRanges(ranges: IpRanges, ip: string) {
  const address = ipaddr.process(ip);
  const bytes = address.toByteArray();
  return [...(ranges.get(address.kind()) ?? [])].some(([prefix, networks]) =>
    networks.has(networkKey(bytes, prefix)),
  );
}

export function verifyBot(
  bot: CrawlerBot,
  ip: string | null,
  snapshot: Selectable<BotIpRangeSnapshots> | undefined,
  at: Date,
  now: Date,
) {
  const result = (
    verification: string,
    verification_reason: string | null,
    verification_basis: string | null = null,
  ) => ({
    verification,
    verification_reason,
    verification_basis,
    ip_range_snapshot_id: snapshot?.id ?? null,
  });
  if (!ip) return result('unverifiable', 'missing_ip');
  if (bot.verification.method === 'none') return result('unverifiable', 'no_published_ranges');
  if (snapshot?.status !== 'succeeded') return result('unverifiable', 'no_snapshot');
  if (now.getTime() - snapshot.fetched_at.getTime() > crawlLogs.ip_range_max_age_hours * 3600000)
    return result('unverifiable', 'stale_snapshot');
  if (
    at.getTime() - snapshot.fetched_at.getTime() >
    crawlLogs.ip_range_contemporaneous_hours * 3600000
  )
    return result('unverifiable', 'stale_snapshot');
  try {
    const matches = inRanges(ipRanges(snapshot), ip);
    const basis =
      Math.abs(snapshot.fetched_at.getTime() - at.getTime()) <=
      crawlLogs.ip_range_contemporaneous_hours * 3600000
        ? 'contemporaneous'
        : 'later_snapshot';
    if (!matches)
      return basis === 'contemporaneous'
        ? result('failed_verification', 'ip_outside_ranges')
        : result('unverifiable', 'later_snapshot_mismatch');
    return result('verified', null, basis);
  } catch {
    return result('unverifiable', 'invalid_ip');
  }
}
