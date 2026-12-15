-- 0020_commerce_answer_extractions.sql
-- Every answer's products and brands are extracted once per resolver template and reused by
-- later catalog revisions, and a competitor seen in an answer no shopping target asked about is
-- recorded without a target.
ALTER TABLE public.commerce_competitor_candidates
  ALTER COLUMN target_kind DROP NOT NULL,
  ALTER COLUMN target_id DROP NOT NULL,
  ADD CONSTRAINT ck_commerce_competitor_candidates_target
    CHECK ((target_kind IS NULL) = (target_id IS NULL));

CREATE TABLE public.commerce_answer_extractions (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    artifact_id uuid NOT NULL,
    resolver_template_version character varying(64) NOT NULL,
    model_version character varying(128) NOT NULL,
    spans jsonb NOT NULL,
    items jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT commerce_answer_extractions_pkey PRIMARY KEY (id),
    CONSTRAINT uq_commerce_answer_extraction UNIQUE (artifact_id, resolver_template_version),
    CONSTRAINT commerce_answer_extractions_workspace_id_fkey FOREIGN KEY (workspace_id)
      REFERENCES public.workspaces(id) ON DELETE CASCADE,
    CONSTRAINT commerce_answer_extractions_workspace_id_project_id_fkey
      FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT commerce_answer_extractions_artifact_id_fkey FOREIGN KEY (artifact_id)
      REFERENCES public.raw_response_artifacts(id) ON DELETE CASCADE
);
CREATE INDEX ix_commerce_answer_extractions_workspace_id
  ON public.commerce_answer_extractions USING btree (workspace_id);
CREATE INDEX ix_commerce_answer_extractions_project_id
  ON public.commerce_answer_extractions USING btree (project_id);

REVOKE UPDATE, DELETE ON public.commerce_answer_extractions FROM citeladder_app;

-- 0021_source_page_fetch_provenance.sql
-- Source pages are fetched through a web-extract provider; each snapshot records which
-- provider and driver fetched it. Both stay null when nothing was fetched.
ALTER TABLE public.source_page_snapshots
  ADD COLUMN fetch_provider character varying(32),
  ADD COLUMN fetch_driver character varying(64);

-- 0022_drop_crawl_walk_depth.sql
-- The provider URL map replaced the HTML link walk, so its frontier, the walk depth and
-- referrer of each URL, and link rewrites are gone. Click depth is no longer measured;
-- the link graph keeps only whether a page is reachable from the homepage (null when
-- the homepage was not analyzed).
DROP TABLE public.site_discovery_frontier;

ALTER TABLE public.site_crawl_tasks
  DROP COLUMN depth,
  DROP COLUMN parent_site_url_id;

ALTER TABLE public.site_url_observations
  DROP COLUMN depth,
  DROP COLUMN parent_site_url_id,
  DROP COLUMN rewrite_reason,
  DROP COLUMN rewrite_version;

ALTER TABLE public.site_urls DROP COLUMN depth;

ALTER TABLE public.site_page_link_metrics
  DROP COLUMN depth_from_home,
  ADD COLUMN reachable_from_home boolean;

ALTER TABLE public.site_observed_architectures DROP COLUMN structure_depth;

-- 0023_site_health_write_indexes.sql
-- Site Health write path: drop indexes no reader uses, give the hot readers an index that
-- matches them, and tune the update-heavy tables.

-- No query filters on source_artifact_id. The FK action on an artifact delete matches
-- (crawl_id, source_artifact_id), so an index leading with crawl_id serves it: issues keep
-- ix_site_issues_filter and observations get a crawl_id index, which the per-page
-- source_artifact_id update does not touch, so that update can be HOT.
DROP INDEX public.ix_site_url_observations_source_artifact_id;
DROP INDEX public.ix_site_issues_source_artifact_id;
CREATE INDEX ix_site_url_observations_crawl_id ON public.site_url_observations
  USING btree (crawl_id);

-- CO-5: the workspace-only index becomes a composite that still leads with workspace_id.
DROP INDEX public.ix_site_rule_evaluations_workspace_id;
CREATE INDEX ix_site_rule_evaluations_workspace_analysis ON public.site_rule_evaluations
  USING btree (workspace_id, analysis_id);

-- Only revisions set supersedes_analysis_id; the FK lookup it serves is an equality.
DROP INDEX public.ix_site_page_analyses_supersedes_analysis_id;
CREATE INDEX ix_site_page_analyses_supersedes_analysis_id ON public.site_page_analyses
  USING btree (supersedes_analysis_id) WHERE (supersedes_analysis_id IS NOT NULL);

-- The overdue check reads a crawl's latest completion every maintenance pass.
CREATE INDEX ix_site_crawl_tasks_workspace_crawl_completed ON public.site_crawl_tasks
  USING btree (workspace_id, crawl_id, completed_at) WHERE (completed_at IS NOT NULL);

-- Latest attempt per task within one crawl partition, in the order snapshot eligibility
-- reads it. It leads with crawl_id, so it replaces the crawl-only index.
DROP INDEX public.ix_site_fetch_attempts_crawl_id;
CREATE INDEX ix_site_fetch_attempts_crawl_task_latest ON public.site_fetch_attempts
  USING btree (crawl_id, task_id, attempt_number DESC, request_ordinal DESC, id DESC);

-- A crawl row takes many progress updates on unindexed columns: leave room for HOT updates
-- and vacuum the small table often.
ALTER TABLE public.site_crawls SET (
  fillfactor = 70,
  autovacuum_vacuum_threshold = 20,
  autovacuum_vacuum_scale_factor = 0.02
);

-- Every task is updated several times (claim, heartbeat, settle) on indexed columns, so
-- dead tuples pile up while the table keeps growing; vacuum and analyze it sooner.
ALTER TABLE public.site_crawl_tasks SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);

-- 0024_page_analysis_context_sources.sql
-- A page analysis records where its sitemap, site-facts and audit-time context came from
-- once, on the analysis row, instead of copying it into the evidence of every rule
-- evaluation and issue of the page.
ALTER TABLE public.site_page_analyses ADD COLUMN context_sources jsonb;

-- 0025_site_crawl_task_lease_partial.sql
-- Only leased and running tasks are looked up by lease expiry (lease recovery and the
-- expired-lease probe), so a settled task no longer writes or keeps an entry here.
DROP INDEX public.ix_site_crawl_tasks_lease;
CREATE INDEX ix_site_crawl_tasks_lease ON public.site_crawl_tasks
  USING btree (status, lease_expires_at) WHERE (status IN ('leased', 'running'));

-- 0026_site_rule_evaluation_site_scope.sql
-- Site-scoped evaluations are a dozen rows per crawl among tens of thousands of page rows.
-- Finalize and the score summary look them up by analysis and by id; without these the
-- lookups read every page evaluation's heap row to test its scope (16-19 s each on a
-- 3,000-page crawl).
CREATE INDEX ix_site_rule_evaluations_site_analysis ON public.site_rule_evaluations
  USING btree (workspace_id, analysis_id) WHERE (scope = 'site');
CREATE INDEX ix_site_rule_evaluations_site_id ON public.site_rule_evaluations
  USING btree (id) WHERE (scope = 'site');

-- 0027_commerce_observation_rating.sql
-- A rating and review count quoted for the single product of an answer line or card.
ALTER TABLE public.commerce_recommendation_observations
  ADD COLUMN observed_rating numeric(3,2),
  ADD COLUMN observed_review_count integer,
  ADD CONSTRAINT ck_commerce_observation_rating
    CHECK (observed_rating IS NULL OR (observed_rating >= 0 AND observed_rating <= 5)),
  ADD CONSTRAINT ck_commerce_observation_review_count
    CHECK (observed_review_count IS NULL OR observed_review_count >= 0);

-- 0028_commerce_candidate_page_key.sql
ALTER TABLE public.commerce_competitor_candidates
  DROP CONSTRAINT uq_commerce_competitor_candidate;
CREATE UNIQUE INDEX uq_commerce_competitor_candidate_page
  ON public.commerce_competitor_candidates (project_id, target_kind, target_id, canonical_url)
  WHERE canonical_url <> '';
CREATE UNIQUE INDEX uq_commerce_competitor_candidate_name
  ON public.commerce_competitor_candidates
  (project_id, target_kind, target_id, md5(lower(brand_name) || chr(1) || lower(product_name)))
  WHERE canonical_url = '';

-- 0029_citation_origin.sql
ALTER TABLE public.citations
  ADD COLUMN citation_origin character varying(24) DEFAULT 'provider'::character varying NOT NULL;
ALTER TABLE public.citations
  ADD CONSTRAINT ck_citations_citation_origin
  CHECK (citation_origin IN ('provider', 'inline_link')) NOT VALID;
ALTER TABLE public.citations VALIDATE CONSTRAINT ck_citations_citation_origin;

-- 0030_commerce_product_list_price.sql
ALTER TABLE public.commerce_products
  ADD COLUMN list_price numeric(14,2);
ALTER TABLE public.commerce_products
  ADD CONSTRAINT ck_commerce_products_list_price
  CHECK (list_price IS NULL OR list_price > 0) NOT VALID;
ALTER TABLE public.commerce_products VALIDATE CONSTRAINT ck_commerce_products_list_price;

-- 0031_crawl_scoped_autoanalyze.sql
-- A new crawl's rows reach the planner only at autoanalyze, which by default waits for 10%
-- of a table to change. Until then every crawl-scoped read estimates the crawl at one row and
-- picks nested loops that rescan the crawl per row. Analyze these tables after a fixed
-- number of changed rows instead, so a crawl's statistics land while it runs.

ALTER TABLE public.site_page_analyses SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 1000
);
ALTER TABLE public.site_crawl_tasks SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 1000
);
ALTER TABLE public.site_page_link_metrics SET (
  autovacuum_analyze_scale_factor = 0,
  autovacuum_analyze_threshold = 1000
);

-- A partitioned parent takes no autovacuum options: set them on every existing leaf.
DO $$
DECLARE
    leaf regclass;
BEGIN
    FOR leaf IN
        SELECT t.relid FROM unnest(ARRAY['public.site_fetch_artifacts', 'public.site_issues',
                                         'public.site_url_observations']::regclass[]) AS p(parent),
               pg_partition_tree(p.parent) AS t
        WHERE t.isleaf
    LOOP
        EXECUTE format('ALTER TABLE %s SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 1000)', leaf);
    END LOOP;
END
$$;

-- New monthly partitions get the same options.
CREATE OR REPLACE FUNCTION public.site_evidence_month_partition(p_table text, p_month date) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_catalog'
    SET lock_timeout TO '5s'
    AS $_$
DECLARE
    key text := CASE p_table WHEN 'site_rule_evaluations' THEN 'analysis_id' ELSE 'crawl_id' END;
    month date := date_trunc('month', p_month::timestamp)::date;
    lo uuid := site_evidence_month_bound(month);
    hi uuid := site_evidence_month_bound((month + interval '1 month')::date);
    part text := format('%s_p%s', p_table, to_char(month, 'YYYY_MM'));
    analyze_early text := 'autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 1000';
    overlap boolean;
BEGIN
    IF p_table NOT IN ('site_crawl_events', 'site_fetch_artifacts', 'site_fetch_attempts',
                       'site_issues', 'site_rule_evaluations', 'site_url_observations') THEN
        RAISE EXCEPTION 'not a Site Health evidence table: %', p_table;
    END IF;
    IF to_regclass(format('public.%I', part)) IS NOT NULL THEN
        RETURN 'exists';
    END IF;
    -- The create takes this lock anyway; taking it first stops a writer
    -- filling the range between the check and the create.
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', p_table);
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I >= $1 AND %I < $2)',
                   p_table || '_default', key, key)
        INTO overlap USING lo, hi;
    IF overlap THEN
        RETURN 'overlaps_default';
    END IF;
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)%s',
                   part, p_table, lo, hi,
                   CASE p_table
                       WHEN 'site_url_observations' THEN ' WITH (fillfactor = 75, ' || analyze_early || ')'
                       WHEN 'site_fetch_artifacts' THEN ' WITH (' || analyze_early || ')'
                       WHEN 'site_issues' THEN ' WITH (' || analyze_early || ')'
                       ELSE ''
                   END);
    -- The services reach rows only through the parent, whose grants apply.
    EXECUTE format('REVOKE ALL ON public.%I FROM citeladder_app', part);
    -- The parent's workspace/crawl dependency; a partition does not inherit it.
    IF p_table IN ('site_fetch_artifacts', 'site_issues', 'site_url_observations') THEN
        EXECUTE format('CREATE STATISTICS public.%I (dependencies) ON workspace_id, crawl_id FROM public.%I',
                       'st_' || part || '_workspace_crawl', part);
    END IF;
    RETURN 'created';
EXCEPTION WHEN lock_not_available THEN
    RETURN 'lock_busy';
END
$_$;

-- 0032_catalog_projection_reads.sql
-- The catalog screen reads a project's in-flight and newest projection task on every load.
-- Without this index both reads visit every analytics_tasks row of the project.
CREATE INDEX ix_analytics_tasks_project_kind_created ON public.analytics_tasks
  USING btree (workspace_id, project_id, task_kind, created_at DESC);

-- Every commerce read plans from these tables' statistics. A new project's first passes
-- stay below the default analyze threshold, so the planner assumes one row; analyze them
-- now and sooner after each write burst.
ALTER TABLE public.commerce_match_passes SET (
  autovacuum_analyze_threshold = 20,
  autovacuum_analyze_scale_factor = 0.05
);
ALTER TABLE public.commerce_catalog_revisions SET (
  autovacuum_analyze_threshold = 20,
  autovacuum_analyze_scale_factor = 0.05
);
ANALYZE public.commerce_match_passes, public.commerce_catalog_revisions;

-- 0033_traffic_stat_cleanup.sql
-- Production holds only demo data (owner, 2026-12-10). Traffic snapshots built before the day-only
-- stats rule and the Performance row cap carry about 650k unread week/month stat rows and uncapped
-- day dimensions. Deleting them row by row reads and rewrites about 1 GB on the database's
-- pd-standard disk, which cannot be shown to finish inside the 900 s migrate job; TRUNCATE drops
-- the files at commit in milliseconds.
--
-- Listing the four tables instead of CASCADE makes the statement fail if another table ever
-- references traffic_snapshots, rather than emptying it too.
TRUNCATE public.traffic_snapshots,
    public.performance_dimension_stats,
    public.traffic_page_stats,
    public.traffic_query_stats;

-- Scheduled syncs are off, so nothing else would rebuild them. Queue one traffic snapshot refresh
-- per project, as a completed sync does (integrations/projections.ts enqueueTrafficRefresh), over
-- the window of its latest succeeded sync that imported a TRAFFIC_REFRESH_TRIGGER_DATASETS
-- dataset. The refresh rebuilds that window, the presets, the last-synced window and the demand
-- window from the stored integration_metric_rows, with no provider call.
INSERT INTO public.analytics_tasks (
    id, workspace_id, project_id, task_kind, payload, idempotency_key, status, priority,
    randomized_position, available_at, attempt_count, max_attempts, error_code, error_detail,
    created_at, updated_at
)
SELECT gen_random_uuid(), run.workspace_id, run.project_id, 'traffic_snapshot_refresh',
    jsonb_build_object(
        'window_start', to_char(run.window_start, 'YYYY-MM-DD'),
        'window_end', to_char(run.window_end, 'YYYY-MM-DD'),
        'source_revision', run.id
    ),
    'analytics:traffic_snapshot_refresh:' || run.project_id || ':0033_traffic_stat_cleanup',
    'queued', 0, 0, now(), 0, 3, '', '', now(), now()
FROM (
    SELECT DISTINCT ON (r.workspace_id, r.project_id) r.*
    FROM public.integration_sync_runs r
    WHERE r.status = 'succeeded'
      AND EXISTS (
          SELECT 1 FROM public.integration_import_artifacts a
          WHERE a.workspace_id = r.workspace_id AND a.sync_run_id = r.id
            AND a.dataset IN ('bing_page_daily', 'bing_query_daily', 'ga4_channel_daily', 'ga4_landing_daily', 'ga4_source_medium_daily', 'gsc_country_daily', 'gsc_day_daily', 'gsc_device_daily', 'gsc_page_daily', 'gsc_query_daily')
      )
    ORDER BY r.workspace_id, r.project_id, r.window_end DESC, r.created_at DESC, r.id DESC
) run
ON CONFLICT (idempotency_key) DO NOTHING;

-- 0034_traffic_refresh_requeue.sql
-- The refreshes 0033 queued deleted each rewritten snapshot's stats through the workspace index,
-- because the planner estimated the rows written earlier in the same transaction at one row; two
-- attempts hit the statement timeout and the task ended failed. Snapshot writes now read only the
-- snapshot's rows, so queue those timed-out refreshes again with their attempts reset. A refresh
-- that failed for any other reason (an expired trial) stays failed.
UPDATE public.analytics_tasks
SET status = 'queued',
    attempt_count = 0,
    available_at = now(),
    lease_owner = NULL,
    lease_expires_at = NULL,
    heartbeat_at = NULL,
    error_code = '',
    error_detail = '',
    completed_at = NULL,
    updated_at = now()
WHERE task_kind = 'traffic_snapshot_refresh'
  AND idempotency_key LIKE 'analytics:traffic_snapshot_refresh:%:0033_traffic_stat_cleanup'
  AND status = 'failed'
  AND error_code = 'query_timeout';

-- 0035_drop_observation_crawl_index.sql
-- Every observation partition already has the unique (crawl_id, site_url_id) index, which serves
-- any crawl_id lookup and the artifact FK action. With the single-column index present, a crawl
-- that has no statistics yet probes it and filters site_url_id row by row, so site setup's
-- per-hash observation lookup rescans the crawl's observations once per URL.
DROP INDEX public.ix_site_url_observations_crawl_id;

-- 0036_first_load_read_indexes.sql
-- Commerce reads join audit_tasks by (workspace_id, id) for a few narrow columns of ~2 kB rows;
-- covering them lets a cold first load read index pages instead of the whole heap.
CREATE INDEX ix_audit_tasks_ws_id_settled ON public.audit_tasks
  USING btree (workspace_id, id)
  INCLUDE (status, completed_at, audit_id, prompt_snapshot_id, logical_engine);

-- The Performance table's default first page (most clicks first) reads its rows in index order.
CREATE INDEX ix_performance_dimension_stats_clicks ON public.performance_dimension_stats
  USING btree (snapshot_id, dimension, ((metrics ->> 'clicks')::double precision) DESC NULLS LAST, id);

-- Demand "latest" shows how many ids a snapshot holds; storing the counts keeps it from
-- reading the id arrays out of TOAST.
ALTER TABLE public.demand_snapshots
  ADD COLUMN source_artifact_count integer NOT NULL
    GENERATED ALWAYS AS (jsonb_array_length(source_artifact_ids)) STORED,
  ADD COLUMN source_metric_row_count integer NOT NULL
    GENERATED ALWAYS AS (jsonb_array_length(source_metric_row_ids)) STORED;

-- 0037_site_page_read_covering_indexes.sql
-- The Site Health pages read takes every page's latest audit from the crawl's current analyses.
-- Carrying the columns that read uses in the key lets it scan the index alone instead of a heap
-- page per analysis. The new index is built before the old one is dropped, so the table keeps
-- its unique key throughout and reads wait only for the drop, at the end of the transaction.
CREATE UNIQUE INDEX uq_site_page_analysis_current_covering ON public.site_page_analyses
    USING btree (crawl_id, site_url_id) INCLUDE (workspace_id, id, status, created_at, finalized_at)
    WHERE is_current;

-- An index-only scan skips the heap only on pages the visibility map marks all-visible, which
-- only a vacuum does. By default a table waits for 20% of its rows to change, so a new crawl's
-- analyses would stay unmarked for days: vacuum after a fixed number of changed rows instead.
ALTER TABLE public.site_page_analyses SET (
  autovacuum_vacuum_insert_scale_factor = 0,
  autovacuum_vacuum_insert_threshold = 1000,
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 1000
);

DROP INDEX public.uq_site_page_analysis_current;
ALTER INDEX public.uq_site_page_analysis_current_covering RENAME TO uq_site_page_analysis_current;
