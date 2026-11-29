ALTER TABLE public.site_sitemap_entries ADD COLUMN declared_kind character varying(32);

ALTER TABLE public.search_intelligence_runs ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE public.search_intelligence_runs DROP CONSTRAINT search_intelligence_runs_connection_id_fkey;
ALTER TABLE public.search_intelligence_runs
    ADD CONSTRAINT search_intelligence_runs_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.provider_connections(id) ON DELETE SET NULL;

ALTER TABLE public.prompts ADD COLUMN fact_check boolean;

CREATE TABLE public.search_console_page_daily (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    reporting_date date NOT NULL,
    url_hash character varying(64) NOT NULL,
    canonical_url character varying(2048) NOT NULL,
    clicks integer NOT NULL,
    impressions integer NOT NULL,
    position_weighted double precision NOT NULL,
    position_impressions integer NOT NULL,
    source_metric_row_ids jsonb NOT NULL,
    formula_version character varying(64) NOT NULL,
    CONSTRAINT ck_search_console_page_daily_counts CHECK (clicks >= 0 AND impressions >= 0 AND position_impressions >= 0 AND position_weighted >= 0)
);

ALTER TABLE ONLY public.search_console_page_daily
    ADD CONSTRAINT search_console_page_daily_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.search_console_page_daily
    ADD CONSTRAINT uq_search_console_page_daily_grain UNIQUE (workspace_id, project_id, reporting_date, url_hash);

ALTER TABLE ONLY public.search_console_page_daily
    ADD CONSTRAINT search_console_page_daily_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

CREATE TABLE public.organic_landing_daily (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    reporting_date date NOT NULL,
    url_hash character varying(64) NOT NULL,
    canonical_url character varying(2048) NOT NULL,
    sessions integer NOT NULL,
    key_events double precision NOT NULL,
    source_metric_row_ids jsonb NOT NULL,
    formula_version character varying(64) NOT NULL,
    CONSTRAINT ck_organic_landing_daily_counts CHECK (sessions >= 0 AND key_events >= 0)
);

ALTER TABLE ONLY public.organic_landing_daily
    ADD CONSTRAINT organic_landing_daily_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.organic_landing_daily
    ADD CONSTRAINT uq_organic_landing_daily_grain UNIQUE (workspace_id, project_id, reporting_date, url_hash);

ALTER TABLE ONLY public.organic_landing_daily
    ADD CONSTRAINT organic_landing_daily_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;
