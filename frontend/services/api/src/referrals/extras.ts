import { policy } from '../config.ts';
import { observesZero } from '../integrations/partitions.ts';
import { compareText } from '../text-order.ts';
import type { ReferralDay, ReferralDays } from './days.ts';
import { emptyCounts, emptySource, type Counts } from './landing.ts';

const ATTRIBUTED = policy.referrals.datasets.attributed_source_medium_daily;
const REVENUE_DATASETS = ['ga4_ecommerce_source_medium_daily', ATTRIBUTED, 'ga4_landing_daily'];

function addTo(target: Counts, value: Counts) {
  target.sessions += value.sessions;
  target.engaged_sessions += value.engaged_sessions;
  target.key_events += value.key_events;
}

function windowTotals(days: readonly ReferralDay[]) {
  const channels = { ai: emptyCounts(), organic: emptyCounts(), total: emptyCounts() };
  const sources: ReferralDay['sources'] = new Map();
  const artifactIds = new Set<string>();
  for (const day of days) {
    addTo(channels.ai, day.channels.ai);
    addTo(channels.organic, day.channels.organic);
    addTo(channels.total, day.channels.total);
    for (const [name, counts] of day.sources) {
      const source = sources.get(name) ?? emptySource();
      addTo(source, counts);
      source.transactions += counts.transactions;
      source.purchase_revenue += counts.purchase_revenue;
      source.attributed_key_events += counts.attributed_key_events;
      source.attributed_revenue += counts.attributed_revenue;
      sources.set(name, source);
    }
    for (const id of day.artifactIds) artifactIds.add(id);
  }
  return { channels, sources, artifactIds };
}

export function referralExtras(projected: ReferralDays, start: string, end: string) {
  const days = projected.days.filter((d) => d.day >= start && d.day <= end);
  const unattributed = days.reduce((total, d) => total + d.unattributed, 0);
  const { channels, sources, artifactIds } = windowTotals(days);
  const quality = Object.fromEntries(
    Object.entries(projected.quality).map(([dataset, q]) => [
      dataset,
      q.filter((d) => d.day >= start && d.day <= end),
    ]),
  );
  const reported = (dataset: string) => quality[dataset] ?? [];
  const usable = (dataset: string) => reported(dataset).every(observesZero);
  const measure = (counts: Counts, valid: boolean) => ({
    sessions: counts.sessions >= 0 && (valid || counts.sessions > 0) ? counts.sessions : null,
    key_events:
      counts.key_events >= 0 && (valid || counts.key_events > 0) ? counts.key_events : null,
    engagement_rate:
      valid && counts.sessions > 0 ? counts.engaged_sessions / counts.sessions : null,
  });
  const channelValid = usable('ga4_channel_daily') && usable('ga4_source_medium_daily');
  const other = {
    sessions: channels.total.sessions - channels.ai.sessions - channels.organic.sessions,
    engaged_sessions:
      channels.total.engaged_sessions -
      channels.ai.engaged_sessions -
      channels.organic.engaged_sessions,
    key_events: channels.total.key_events - channels.ai.key_events - channels.organic.key_events,
  };
  const currencies = [
    ...new Set(
      REVENUE_DATASETS.flatMap((dataset) => reported(dataset).map((q) => q.currency_code)).filter(
        Boolean,
      ),
    ),
  ];
  const money = (dataset: string) =>
    currencies.length === 1 &&
    usable(dataset) &&
    reported(dataset).every((q) => q.currency_code === currencies[0]);
  return {
    unattributed_landing: usable('ga4_landing_daily') || unattributed > 0 ? unattributed : null,
    analytics_quality: quality,
    scope: 'property-wide',
    reporting_timezone:
      reported('ga4_source_medium_daily').find((q) => q.reporting_timezone)?.reporting_timezone ??
      null,
    currency_code: currencies.length === 1 ? currencies[0] : null,
    source_measures: [...sources].map(([ai_source, s]) => ({
      ai_source,
      ...measure(s, usable('ga4_source_medium_daily')),
      transactions: usable('ga4_ecommerce_source_medium_daily') ? s.transactions : null,
      purchase_revenue: money('ga4_ecommerce_source_medium_daily') ? s.purchase_revenue : null,
      attributed_key_events: usable(ATTRIBUTED) ? s.attributed_key_events : null,
      attributed_purchase_revenue: money(ATTRIBUTED) ? s.attributed_revenue : null,
    })),
    channel_comparison: [
      { channel: 'AI referrals', ...measure(channels.ai, channelValid) },
      { channel: 'Organic Search', ...measure(channels.organic, channelValid) },
      {
        channel: 'All other sessions',
        ...(Object.values(other).every((v) => v >= 0)
          ? measure(other, channelValid)
          : { sessions: null, key_events: null, engagement_rate: null }),
      },
    ],
    source_metric_row_count: days.reduce((total, d) => total + d.rows, 0),
    source_artifact_ids: [...artifactIds]
      .sort(compareText)
      .slice(0, policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT),
  };
}
