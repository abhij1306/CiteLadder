import { sql, type RawBuilder } from 'kysely';

import { policy } from '../config.ts';

export const SLOT_RANKING = sql`(o.order_observable AND o.rank IS NOT NULL) DESC,
      (o.surface_kind = 'shopping_result') DESC, o.rank ASC NULLS LAST, o.created_at, o.id`;

const PUBLIC_SUFFIX = '([.](co|com|net|org|gov|edu|ac|ne|or))?[.][a-z]+$';
const hostLabel = (host: RawBuilder<unknown>) =>
  sql`regexp_replace(regexp_replace(lower(${host}), ${PUBLIC_SUFFIX}, ''), '^.*[.]', '')`;
export const merchantKey = (name: RawBuilder<unknown>, domain: RawBuilder<unknown>) => sql<string>`
               regexp_replace(
                 CASE WHEN ${name} IS NULL OR ${name} ~* '^[a-z0-9-]+([.][a-z0-9-]+)+$'
                      THEN ${hostLabel(sql`coalesce(${name}, ${domain})`)}
                      ELSE lower(${name})
                 END, '[^[:alnum:]]+', '', 'g')`;

export const merchantSeen = () => sql`
    merchant_seen AS (
      SELECT * FROM (
        SELECT o.holder_id, o.task_id, n.name, o.merchant_domain AS domain,
               ${merchantKey(sql.ref('n.name'), sql.ref('o.merchant_domain'))} AS key
        FROM observed o
        CROSS JOIN LATERAL (
          SELECT nullif(btrim(coalesce(o.observed_merchant_name, '')), '') AS name) n
        WHERE o.surface_kind <> 'recommendation'
           OR o.parser_version <> ALL(${policy.commerce.products.merchant_untrusted_parsers}::text[])
      ) m WHERE m.key <> ''
    )`;

export const MERCHANT_LABEL = sql<string>`coalesce(mode() WITHIN GROUP (ORDER BY name),
      mode() WITHIN GROUP (ORDER BY domain))`;

export const MERCHANT_DOMAIN = sql<string>`coalesce(mode() WITHIN GROUP (ORDER BY nullif(domain, '')), '')`;

const nameKey = (name: string) => name.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
const hostKey = (host: string) =>
  nameKey(host.toLowerCase().replace(new RegExp(PUBLIC_SUFFIX, 'u'), '').split('.').at(-1) ?? '');
export const namesHost = (name: string, host: string) =>
  Boolean(name) && nameKey(name) === hostKey(host);

export const ratedRows = () => sql`
    rated AS (
      SELECT DISTINCT ON (o.task_id, o.holder_id) o.holder_id,
             o.observed_rating::float8 AS rating,
             max(o.observed_review_count) OVER (PARTITION BY o.task_id, o.holder_id) AS reviews
      FROM observed o WHERE o.holder_id IS NOT NULL AND o.observed_rating IS NOT NULL
      ORDER BY o.task_id, o.holder_id, ${SLOT_RANKING}
    )`;

export const RATING_OF = sql`json_build_object(
      'median', percentile_cont(0.5) WITHIN GROUP (ORDER BY r.rating), 'reviews', max(r.reviews))`;
