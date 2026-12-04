CREATE INDEX ix_integration_metric_rows_project_dataset ON public.integration_metric_rows USING btree (project_id, dataset, property_ref, resync_seq, date);

CREATE TABLE public.web_analytics_snapshots (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    preset_window_days integer NOT NULL,
    window_start date NOT NULL,
    window_end date NOT NULL,
    report jsonb NOT NULL,
    source_revision character varying(64) NOT NULL,
    formula_version character varying(64) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    channel character varying(128) DEFAULT ''::character varying NOT NULL,
    CONSTRAINT ck_web_analytics_snapshots_window CHECK (window_start <= window_end AND preset_window_days > 0)
);

ALTER TABLE ONLY public.web_analytics_snapshots
    ADD CONSTRAINT web_analytics_snapshots_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.web_analytics_snapshots
    ADD CONSTRAINT uq_web_analytics_snapshots_preset UNIQUE (workspace_id, project_id, preset_window_days, channel);

ALTER TABLE ONLY public.web_analytics_snapshots
    ADD CONSTRAINT web_analytics_snapshots_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

CREATE TABLE public.web_analytics_views (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name character varying(80) NOT NULL,
    range character varying(16) NOT NULL,
    channel character varying(128) DEFAULT ''::character varying NOT NULL,
    path character varying(128) NOT NULL,
    tab character varying(32) DEFAULT ''::character varying NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_web_analytics_views_name CHECK (length(btrim(name)) > 0)
);

ALTER TABLE ONLY public.web_analytics_views
    ADD CONSTRAINT web_analytics_views_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.web_analytics_views
    ADD CONSTRAINT uq_web_analytics_views_name UNIQUE (workspace_id, project_id, name);

ALTER TABLE ONLY public.web_analytics_views
    ADD CONSTRAINT web_analytics_views_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;
