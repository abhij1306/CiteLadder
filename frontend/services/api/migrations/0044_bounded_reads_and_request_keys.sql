-- 0044_bounded_reads_and_request_keys.sql
-- A paid provider call that produced no stored answer keeps its usage and cost on its attempt row.
ALTER TABLE public.provider_attempts
  ADD COLUMN usage jsonb,
  ADD COLUMN cost_microusd bigint;

-- The number of anchor text findings of each kind on a page whose stored list was cut.
-- Null means the list is complete, which is true of every row written before this column.
ALTER TABLE public.site_page_link_metrics
  ADD COLUMN anchor_diagnostic_counts jsonb;

CREATE UNIQUE INDEX uq_commerce_product_page
  ON public.commerce_products (project_id, canonical_url)
  WHERE canonical_url <> '';
ALTER TABLE public.commerce_products
  DROP CONSTRAINT uq_commerce_product_url;

-- The products a run or a catalog revision froze, in ordered chunks that runs of one project share.
-- Nothing writes here yet; runs and revisions list the ids of their chunks.
CREATE TABLE public.commerce_frozen_products (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    content_hash character(64) NOT NULL,
    products jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT commerce_frozen_products_pkey PRIMARY KEY (id),
    CONSTRAINT uq_commerce_frozen_products_content UNIQUE (project_id, content_hash),
    CONSTRAINT commerce_frozen_products_workspace_id_fkey FOREIGN KEY (workspace_id)
      REFERENCES public.workspaces(id) ON DELETE CASCADE,
    CONSTRAINT commerce_frozen_products_workspace_id_project_id_fkey
      FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ix_commerce_frozen_products_workspace_id
  ON public.commerce_frozen_products USING btree (workspace_id);

-- What the pages list shows of a finished crawl's own analyses, one array element per page.
-- Reading them from this one row spares a cold list a separate block per page and table.
-- They hold only while page_facts_at equals updated_at: a release that does not know these
-- columns moves updated_at alone, and the list then reads the evidence tables again.
-- Null, as in every row written before, means the same.
ALTER TABLE public.site_issue_catalogs
  ADD COLUMN page_facts_at timestamp with time zone,
  ADD COLUMN page_site_url_ids uuid[],
  ADD COLUMN page_analysis_ids uuid[],
  ADD COLUMN page_statuses text[],
  ADD COLUMN page_issue_counts integer[],
  ADD COLUMN page_aeo_checks_run integer[],
  ADD COLUMN page_aeo_checks_total integer[],
  ADD COLUMN page_robots_excluded boolean[],
  ADD COLUMN page_observed boolean[],
  ADD COLUMN page_inbound_counts integer[],
  ADD COLUMN page_main_content_inbound_counts integer[];

ALTER TABLE public.audit_schedules
  ADD COLUMN confirmed_answers integer,
  ADD CONSTRAINT ck_audit_schedule_confirmed_answers CHECK (confirmed_answers > 0);

-- A start asked for by a signed-in member keeps its request key beside the API key ones.
ALTER TABLE public.api_idempotency
  ADD COLUMN user_id uuid,
  ALTER COLUMN api_key_id DROP NOT NULL;
ALTER TABLE public.api_idempotency
  ADD CONSTRAINT ck_api_idempotency_sender
  CHECK (num_nonnulls(api_key_id, user_id) = 1) NOT VALID;
ALTER TABLE public.api_idempotency VALIDATE CONSTRAINT ck_api_idempotency_sender;
ALTER TABLE public.api_idempotency
  ADD CONSTRAINT api_idempotency_member_fkey
  FOREIGN KEY (workspace_id, user_id)
  REFERENCES public.workspace_members (workspace_id, user_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE public.api_idempotency VALIDATE CONSTRAINT api_idempotency_member_fkey;
CREATE UNIQUE INDEX uq_api_idempotency_member_key
  ON public.api_idempotency (workspace_id, user_id, idempotency_key)
  WHERE user_id IS NOT NULL;

-- The planner takes a workspace or project that its statistics do not contain for one row. By
-- default a table is analyzed again after 50 rows plus 10 % of it changed, so a customer whose
-- first run, crawl or import is a smaller part of the table stays unknown. These tables, which
-- reads join by workspace, project or run, had that default; 20 rows plus 2 % is due earlier at
-- any size and still reads a large table rarely. The crawl's task, analysis and link tables keep
-- their fixed row count, which is due earlier once they are large.
DO $$
DECLARE
    name text;
BEGIN
    FOREACH name IN ARRAY ARRAY[
      'audits', 'audit_tasks', 'audit_prompt_snapshots', 'response_analyses', 'citations',
      'competitor_mentions', 'brand_mentions', 'answer_perceptions', 'audit_source_aggregates',
      'commerce_products', 'commerce_product_categories', 'commerce_product_observations',
      'commerce_recommendation_observations', 'commerce_observation_citations',
      'site_urls', 'site_sitemap_entries', 'monitored_site_urls', 'site_issue_states',
      'site_health_snapshot_analyses'
    ]
    LOOP
        EXECUTE format(
          'ALTER TABLE public.%I SET (autovacuum_analyze_threshold = 20, autovacuum_analyze_scale_factor = 0.02)',
          name
        );
    END LOOP;
END $$;

-- One issue's pages, counted and put in order without reading each issue's evidence and text.
-- About 130 bytes per current issue: 5 MB for a crawl of 2,500 pages with 15 issues each.
CREATE INDEX ix_site_issues_current_rule ON public.site_issues
  USING btree (crawl_id, rule_id)
  INCLUDE (site_url_id, id, created_at, workspace_id, project_id)
  WHERE is_current;
