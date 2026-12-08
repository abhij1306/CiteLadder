-- alerts_notes_segments_rank_meta
CREATE TABLE public.project_alert_rules (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    rule_kind character varying(32) NOT NULL,
    enabled boolean NOT NULL,
    threshold double precision,
    updated_by_user_id uuid,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_project_alert_rules_kind CHECK (rule_kind IN ('visibility_drop', 'share_of_voice_drop', 'new_competitor', 'sentiment_shift', 'contradicted_fact', 'new_objection', 'crawler_errors', 'log_source_stalled', 'run_failed', 'crawl_failed')),
    CONSTRAINT ck_project_alert_rules_threshold CHECK (threshold IS NULL OR (threshold >= 0 AND threshold <= 100))
);

ALTER TABLE ONLY public.project_alert_rules
    ADD CONSTRAINT project_alert_rules_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.project_alert_rules
    ADD CONSTRAINT uq_project_alert_rules_kind UNIQUE (workspace_id, project_id, rule_kind);

ALTER TABLE ONLY public.project_alert_rules
    ADD CONSTRAINT project_alert_rules_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_alert_rules
    ADD CONSTRAINT project_alert_rules_updated_by_user_id_fkey FOREIGN KEY (updated_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

CREATE TABLE public.project_alert_recipients (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    channel character varying(16) NOT NULL,
    user_id uuid,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_project_alert_recipients_channel CHECK (
        CASE channel
            WHEN 'email' THEN user_id IS NOT NULL
            WHEN 'slack' THEN user_id IS NULL
            ELSE false
        END
    )
);

ALTER TABLE ONLY public.project_alert_recipients
    ADD CONSTRAINT project_alert_recipients_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX uq_project_alert_recipients_target ON public.project_alert_recipients USING btree (workspace_id, project_id, channel, user_id) NULLS NOT DISTINCT;

ALTER TABLE ONLY public.project_alert_recipients
    ADD CONSTRAINT project_alert_recipients_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_alert_recipients
    ADD CONSTRAINT project_alert_recipients_member_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES public.workspace_members(workspace_id, user_id) ON DELETE CASCADE;

CREATE TABLE public.workspace_alert_webhooks (
    workspace_id uuid NOT NULL,
    webhook_url_encrypted text NOT NULL,
    updated_by_user_id uuid,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.workspace_alert_webhooks
    ADD CONSTRAINT workspace_alert_webhooks_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY public.workspace_alert_webhooks
    ADD CONSTRAINT workspace_alert_webhooks_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.workspace_alert_webhooks
    ADD CONSTRAINT workspace_alert_webhooks_updated_by_user_id_fkey FOREIGN KEY (updated_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

CREATE TABLE public.alerts (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    rule_kind character varying(32) NOT NULL,
    source_kind character varying(32) NOT NULL,
    source_id uuid NOT NULL,
    dedupe_key character varying(255) NOT NULL,
    subject_ids jsonb NOT NULL,
    detail jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_alerts_rule_kind CHECK (rule_kind IN ('visibility_drop', 'share_of_voice_drop', 'new_competitor', 'sentiment_shift', 'contradicted_fact', 'new_objection', 'crawler_errors', 'log_source_stalled', 'run_failed', 'crawl_failed')),
    CONSTRAINT ck_alerts_source_kind CHECK (source_kind IN ('audit', 'probe_launch', 'customer_voice_run', 'site_crawl', 'crawl_log_source', 'crawl_logs')),
    CONSTRAINT ck_alerts_subject_ids CHECK (jsonb_typeof(subject_ids) = 'array'),
    CONSTRAINT ck_alerts_detail CHECK (jsonb_typeof(detail) = 'object')
);

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT alerts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT uq_alerts_dedupe UNIQUE (workspace_id, project_id, dedupe_key);

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT uq_alerts_ws_project_id UNIQUE (workspace_id, project_id, id);

CREATE INDEX ix_alerts_source ON public.alerts USING btree (workspace_id, project_id, rule_kind, source_id);

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT alerts_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

CREATE TABLE public.alert_deliveries (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    alert_id uuid NOT NULL,
    channel character varying(16) NOT NULL,
    user_id uuid,
    status character varying(16) NOT NULL,
    attempt_count integer NOT NULL,
    error_code character varying(64) NOT NULL,
    sent_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_alert_deliveries_channel CHECK (
        CASE channel
            WHEN 'email' THEN user_id IS NOT NULL
            WHEN 'slack' THEN user_id IS NULL
            ELSE false
        END
    ),
    CONSTRAINT ck_alert_deliveries_status CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
    CONSTRAINT ck_alert_deliveries_sent CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
    CONSTRAINT ck_alert_deliveries_attempts CHECK (attempt_count >= 0)
);

ALTER TABLE ONLY public.alert_deliveries
    ADD CONSTRAINT alert_deliveries_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX uq_alert_deliveries_target ON public.alert_deliveries USING btree (workspace_id, alert_id, channel, user_id) NULLS NOT DISTINCT;

ALTER TABLE ONLY public.alert_deliveries
    ADD CONSTRAINT alert_deliveries_alert_fkey FOREIGN KEY (workspace_id, project_id, alert_id) REFERENCES public.alerts(workspace_id, project_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.alert_deliveries
    ADD CONSTRAINT alert_deliveries_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

REVOKE UPDATE, DELETE ON public.alerts FROM citeladder_app;

CREATE TABLE public.project_notes (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    noted_on date NOT NULL,
    text character varying(280) NOT NULL,
    author_user_id uuid,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_project_notes_text CHECK (length(btrim((text)::text)) > 0)
);

ALTER TABLE ONLY public.project_notes
    ADD CONSTRAINT project_notes_pkey PRIMARY KEY (id);

CREATE INDEX ix_project_notes_project_noted_on ON public.project_notes USING btree (workspace_id, project_id, noted_on);

CREATE INDEX ix_project_notes_author_user_id ON public.project_notes USING btree (author_user_id);

ALTER TABLE ONLY public.project_notes
    ADD CONSTRAINT project_notes_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_notes
    ADD CONSTRAINT project_notes_author_user_id_fkey FOREIGN KEY (author_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.audit_prompt_snapshots
    ADD COLUMN persona character varying(255);

ALTER TABLE public.audit_prompt_snapshots
    ADD CONSTRAINT ck_audit_prompt_snapshots_persona CHECK (persona IS NULL OR length(btrim(persona)) > 0);

ALTER TABLE public.audit_topic_metrics RENAME TO audit_segment_metrics;

ALTER TABLE public.audit_segment_metrics RENAME CONSTRAINT audit_topic_metrics_pkey TO audit_segment_metrics_pkey;

ALTER TABLE public.audit_segment_metrics RENAME CONSTRAINT audit_topic_metrics_workspace_id_fkey TO audit_segment_metrics_workspace_id_fkey;

ALTER TABLE public.audit_segment_metrics RENAME CONSTRAINT audit_topic_metrics_workspace_id_project_id_audit_id_fkey TO audit_segment_metrics_audit_fkey;

ALTER INDEX public.ix_audit_topic_metrics_workspace_id RENAME TO ix_audit_segment_metrics_workspace_id;

ALTER TABLE public.audit_segment_metrics
    ALTER COLUMN topic_id DROP NOT NULL,
    ALTER COLUMN topic_name DROP NOT NULL,
    ADD COLUMN persona character varying(255);

ALTER TABLE public.audit_segment_metrics
    DROP CONSTRAINT uq_audit_topic_metric;

ALTER TABLE public.audit_segment_metrics
    ADD CONSTRAINT uq_audit_segment_metric UNIQUE NULLS NOT DISTINCT (audit_id, topic_id, persona);

ALTER TABLE public.audit_segment_metrics
    ADD CONSTRAINT ck_audit_segment_metrics_segment CHECK ((topic_id IS NOT NULL OR persona IS NOT NULL) AND ((topic_id IS NULL) = (topic_name IS NULL)));

CREATE INDEX ix_audit_segment_metrics_persona ON public.audit_segment_metrics USING btree (workspace_id, project_id, persona) WHERE persona IS NOT NULL;

CREATE TABLE public.rank_keywords (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    keyword character varying(700) NOT NULL,
    keyword_key character varying(700) NOT NULL,
    market_id uuid,
    device character varying(8) NOT NULL,
    created_by_user_id uuid,
    created_at timestamp with time zone NOT NULL,
    stopped_at timestamp with time zone,
    CONSTRAINT ck_rank_keywords_device CHECK (device IN ('desktop', 'mobile')),
    CONSTRAINT ck_rank_keywords_keyword CHECK (btrim(keyword) <> '' AND keyword_key <> '' AND octet_length(keyword_key) <= 2048)
);

ALTER TABLE ONLY public.rank_keywords
    ADD CONSTRAINT rank_keywords_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.rank_keywords
    ADD CONSTRAINT uq_rank_keywords_ws_project_id UNIQUE (workspace_id, project_id, id);

ALTER TABLE ONLY public.rank_keywords
    ADD CONSTRAINT uq_rank_keywords_target UNIQUE NULLS NOT DISTINCT (workspace_id, project_id, market_id, device, keyword_key);

ALTER TABLE ONLY public.rank_keywords
    ADD CONSTRAINT rank_keywords_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.rank_keywords
    ADD CONSTRAINT rank_keywords_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

CREATE TABLE public.rank_checks (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    keyword_id uuid NOT NULL,
    audit_id uuid NOT NULL,
    task_id uuid NOT NULL,
    artifact_id uuid,
    outcome character varying(16) NOT NULL,
    error_code character varying(64) NOT NULL,
    "position" integer,
    url character varying(2048),
    competitor_positions jsonb NOT NULL,
    aio_present boolean,
    aio_cited boolean,
    aio_cited_url character varying(2048),
    location_code integer NOT NULL,
    language_code character varying(16) NOT NULL,
    device character varying(8) NOT NULL,
    serp_depth integer NOT NULL,
    parser_version character varying(64) NOT NULL,
    checked_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_rank_checks_outcome CHECK (
        (outcome = 'observed' AND error_code = '' AND artifact_id IS NOT NULL AND aio_present IS NOT NULL
            AND (aio_present IS TRUE OR aio_cited IS NULL) AND (aio_present IS NOT TRUE OR aio_cited IS NOT NULL))
        OR (outcome = 'failed' AND error_code <> '' AND "position" IS NULL AND aio_present IS NULL AND aio_cited IS NULL)
    ),
    CONSTRAINT ck_rank_checks_position CHECK ("position" IS NULL OR ("position" >= 1 AND "position" <= serp_depth)),
    CONSTRAINT ck_rank_checks_url CHECK (("position" IS NULL) = (url IS NULL)),
    CONSTRAINT ck_rank_checks_cited_url CHECK ((aio_cited IS TRUE) = (aio_cited_url IS NOT NULL)),
    CONSTRAINT ck_rank_checks_device CHECK (device IN ('desktop', 'mobile'))
);

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT rank_checks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT uq_rank_checks_task UNIQUE (task_id);

CREATE INDEX ix_rank_checks_keyword ON public.rank_checks USING btree (workspace_id, project_id, keyword_id, checked_at DESC, id DESC);

CREATE INDEX ix_rank_checks_artifact ON public.rank_checks USING btree (workspace_id, artifact_id);

CREATE INDEX ix_rank_checks_project_created ON public.rank_checks USING btree (workspace_id, project_id, created_at DESC, id DESC);

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT rank_checks_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT rank_checks_keyword_fkey FOREIGN KEY (workspace_id, project_id, keyword_id) REFERENCES public.rank_keywords(workspace_id, project_id, id);

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT rank_checks_task_fkey FOREIGN KEY (workspace_id, project_id, audit_id, task_id) REFERENCES public.audit_tasks(workspace_id, project_id, audit_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.rank_checks
    ADD CONSTRAINT rank_checks_artifact_fkey FOREIGN KEY (workspace_id, artifact_id) REFERENCES public.raw_response_artifacts(workspace_id, id) ON DELETE CASCADE;

REVOKE UPDATE, DELETE ON public.rank_checks FROM citeladder_app;

CREATE TABLE public.page_meta_suggestions (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    site_url_id uuid NOT NULL,
    rule_id character varying(64) NOT NULL,
    status character varying(16) NOT NULL,
    task_id uuid NOT NULL,
    source_crawl_id uuid NOT NULL,
    source_value text,
    suggestion text,
    model character varying(255),
    input_hash character(64),
    error_code character varying(64) NOT NULL,
    requested_by_user_id uuid,
    requested_at timestamp with time zone NOT NULL,
    generated_at timestamp with time zone,
    CONSTRAINT ck_page_meta_suggestions_rule CHECK (rule_id IN ('technical.title_present', 'technical.title_length', 'technical.meta_description_present', 'technical.meta_description_length')),
    CONSTRAINT ck_page_meta_suggestions_status CHECK (
        CASE status
            WHEN 'pending' THEN suggestion IS NULL AND generated_at IS NULL AND error_code = ''
            WHEN 'ready' THEN suggestion IS NOT NULL AND generated_at IS NOT NULL AND model IS NOT NULL AND input_hash IS NOT NULL AND error_code = ''
            WHEN 'failed' THEN suggestion IS NULL AND error_code <> ''
            ELSE false
        END IS TRUE
    ),
    CONSTRAINT ck_page_meta_suggestions_text CHECK (suggestion IS NULL OR char_length(suggestion) BETWEEN 1 AND 1000),
    CONSTRAINT ck_page_meta_suggestions_source CHECK (source_value IS NULL OR char_length(source_value) <= 4000)
);

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT page_meta_suggestions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT uq_page_meta_suggestions_page_rule UNIQUE (workspace_id, project_id, site_url_id, rule_id);

CREATE INDEX ix_page_meta_suggestions_task ON public.page_meta_suggestions USING btree (workspace_id, task_id) WHERE (status = 'pending');

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT page_meta_suggestions_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT page_meta_suggestions_site_url_fkey FOREIGN KEY (site_url_id, project_id, workspace_id) REFERENCES public.site_urls(id, project_id, workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT page_meta_suggestions_crawl_fkey FOREIGN KEY (source_crawl_id, project_id, workspace_id) REFERENCES public.site_crawls(id, project_id, workspace_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.page_meta_suggestions
    ADD CONSTRAINT page_meta_suggestions_requested_by_fkey FOREIGN KEY (requested_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

-- connectors_mvp
ALTER TABLE public.commerce_products
    ADD COLUMN image_count integer,
    ADD CONSTRAINT ck_commerce_products_image_count CHECK (image_count IS NULL OR image_count >= 0);

-- GA4 AI-referral revenue: landing revenue and item revenue per day

ALTER TABLE public.ai_referral_landing_daily ADD COLUMN purchase_revenue double precision;

CREATE TABLE public.ga4_item_revenue_days (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    reporting_date date NOT NULL,
    complete boolean NOT NULL,
    currency_code character varying(3),
    item_rows integer NOT NULL,
    formula_version character varying(64) NOT NULL,
    CONSTRAINT ck_ga4_item_revenue_days_item_rows CHECK (item_rows >= 0)
);

ALTER TABLE ONLY public.ga4_item_revenue_days
    ADD CONSTRAINT ga4_item_revenue_days_pkey PRIMARY KEY (workspace_id, project_id, reporting_date);

ALTER TABLE ONLY public.ga4_item_revenue_days
    ADD CONSTRAINT ga4_item_revenue_days_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

CREATE TABLE public.ga4_item_revenue_daily (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    reporting_date date NOT NULL,
    item_id character varying(2048) NOT NULL,
    ai_item_revenue double precision NOT NULL,
    ai_items_purchased double precision NOT NULL,
    source_metric_row_ids jsonb NOT NULL,
    formula_version character varying(64) NOT NULL,
    CONSTRAINT ck_ga4_item_revenue_daily_item_id_key_bytes CHECK (octet_length((item_id)::text) <= 2048)
);

ALTER TABLE ONLY public.ga4_item_revenue_daily
    ADD CONSTRAINT ga4_item_revenue_daily_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.ga4_item_revenue_daily
    ADD CONSTRAINT uq_ga4_item_revenue_daily_grain UNIQUE (workspace_id, project_id, reporting_date, item_id);

ALTER TABLE ONLY public.ga4_item_revenue_daily
    ADD CONSTRAINT ga4_item_revenue_daily_day_fkey FOREIGN KEY (workspace_id, project_id, reporting_date) REFERENCES public.ga4_item_revenue_days(workspace_id, project_id, reporting_date) ON DELETE CASCADE;

-- bigcommerce: catalog source and token connections
ALTER TABLE public.commerce_csv_imports DROP CONSTRAINT ck_commerce_csv_imports_format;
ALTER TABLE public.commerce_csv_imports
    ADD CONSTRAINT ck_commerce_csv_imports_format CHECK ((source_format IN ('csv', 'merchant_center', 'shopify', 'bigcommerce')));

ALTER TABLE public.integration_oauth_grants DROP CONSTRAINT uq_integration_grant_ws_transport;
CREATE UNIQUE INDEX uq_integration_grant_ws_transport ON public.integration_oauth_grants USING btree (workspace_id, transport) WHERE ((transport)::text <> 'bigcommerce_token'::text);

CREATE UNIQUE INDEX ix_integration_connections_store ON public.integration_connections USING btree (workspace_id, account_ref) WHERE ((provider)::text = 'bigcommerce'::text);

-- merchant-center: product statuses and item-level issues
ALTER TABLE ONLY public.commerce_products
    ADD CONSTRAINT uq_commerce_products_scope_id UNIQUE (workspace_id, project_id, id);

CREATE TABLE public.merchant_center_product_statuses (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    sync_run_id uuid NOT NULL,
    source_artifact_id uuid NOT NULL,
    product_id uuid,
    account_ref character varying(64) NOT NULL,
    merchant_product_name character varying(1024) NOT NULL,
    offer_id character varying(512) NOT NULL,
    destinations jsonb NOT NULL,
    issues jsonb NOT NULL,
    issue_count integer NOT NULL,
    importer_version character varying(64) NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_merchant_center_product_statuses_json CHECK (jsonb_typeof(destinations) = 'array' AND jsonb_typeof(issues) = 'array'),
    CONSTRAINT ck_merchant_center_product_statuses_issue_count CHECK (issue_count = jsonb_array_length(issues)),
    CONSTRAINT ck_merchant_center_product_statuses_name_key_bytes CHECK (octet_length((merchant_product_name)::text) <= 2048)
);

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT merchant_center_product_statuses_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT uq_merchant_center_product_statuses_run_product UNIQUE (sync_run_id, merchant_product_name);

CREATE INDEX ix_merchant_center_product_statuses_latest ON public.merchant_center_product_statuses USING btree (workspace_id, project_id, observed_at DESC);

CREATE INDEX ix_merchant_center_product_statuses_product ON public.merchant_center_product_statuses USING btree (workspace_id, project_id, sync_run_id, product_id);

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT merchant_center_product_statuses_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT merchant_center_product_statuses_run_fkey FOREIGN KEY (workspace_id, sync_run_id) REFERENCES public.integration_sync_runs(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT merchant_center_product_statuses_artifact_fkey FOREIGN KEY (workspace_id, source_artifact_id) REFERENCES public.integration_import_artifacts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.merchant_center_product_statuses
    ADD CONSTRAINT merchant_center_product_statuses_product_fkey FOREIGN KEY (workspace_id, project_id, product_id) REFERENCES public.commerce_products(workspace_id, project_id, id) ON DELETE CASCADE;

REVOKE UPDATE, DELETE ON public.merchant_center_product_statuses FROM citeladder_app;

-- agent_connectors
CREATE TABLE public.agent_connector_clients (
    id uuid NOT NULL,
    connector_id character varying(64) NOT NULL,
    issuer character varying(512) NOT NULL,
    resource character varying(512) NOT NULL,
    authorization_endpoint character varying(2048) NOT NULL,
    token_endpoint character varying(2048) NOT NULL,
    revocation_endpoint character varying(2048),
    redirect_uri character varying(512) NOT NULL,
    client_id character varying(512) NOT NULL,
    client_secret_encrypted text NOT NULL,
    created_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.agent_connector_clients
    ADD CONSTRAINT agent_connector_clients_pkey PRIMARY KEY (id);

CREATE INDEX ix_agent_connector_clients_lookup ON public.agent_connector_clients USING btree (connector_id, issuer, redirect_uri, created_at DESC);

CREATE TABLE public.agent_connector_enablements (
    workspace_id uuid NOT NULL,
    connector_id character varying(64) NOT NULL,
    enabled_by uuid,
    created_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.agent_connector_enablements
    ADD CONSTRAINT agent_connector_enablements_pkey PRIMARY KEY (workspace_id, connector_id);

ALTER TABLE ONLY public.agent_connector_enablements
    ADD CONSTRAINT agent_connector_enablements_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.agent_connector_enablements
    ADD CONSTRAINT agent_connector_enablements_user_fkey FOREIGN KEY (enabled_by) REFERENCES public.users(id) ON DELETE SET NULL;

CREATE TABLE public.agent_connector_grants (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    connector_id character varying(64) NOT NULL,
    client_ref uuid NOT NULL,
    status character varying(24) NOT NULL,
    access_token_encrypted text NOT NULL,
    refresh_token_encrypted text NOT NULL,
    token_expires_at timestamp with time zone,
    token_revision integer NOT NULL,
    refresh_claim_id uuid,
    refresh_claim_expires_at timestamp with time zone,
    granted_scopes jsonb,
    tools jsonb NOT NULL,
    tools_fetched_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_agent_connector_grants_status CHECK ((status IN ('connected', 'needs_reauth'))),
    CONSTRAINT ck_agent_connector_grants_tools CHECK (jsonb_typeof(tools) = 'array'),
    CONSTRAINT ck_agent_connector_grants_revision CHECK (token_revision >= 0)
);

ALTER TABLE ONLY public.agent_connector_grants
    ADD CONSTRAINT agent_connector_grants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.agent_connector_grants
    ADD CONSTRAINT uq_agent_connector_grants_member UNIQUE (workspace_id, user_id, connector_id);

ALTER TABLE ONLY public.agent_connector_grants
    ADD CONSTRAINT agent_connector_grants_member_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES public.workspace_members(workspace_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.agent_connector_grants
    ADD CONSTRAINT agent_connector_grants_client_fkey FOREIGN KEY (client_ref) REFERENCES public.agent_connector_clients(id);

CREATE INDEX ix_agent_connector_grants_client ON public.agent_connector_grants USING btree (client_ref);

CREATE TABLE public.agent_connector_oauth_states (
    id uuid NOT NULL,
    state_hash character varying(64) NOT NULL,
    browser_nonce_hash character varying(64) NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    connector_id character varying(64) NOT NULL,
    client_ref uuid NOT NULL,
    code_verifier_encrypted text NOT NULL,
    return_to character varying(512),
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.agent_connector_oauth_states
    ADD CONSTRAINT agent_connector_oauth_states_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.agent_connector_oauth_states
    ADD CONSTRAINT uq_agent_connector_oauth_states_state UNIQUE (state_hash);

CREATE INDEX ix_agent_connector_oauth_states_member ON public.agent_connector_oauth_states USING btree (workspace_id, user_id);

ALTER TABLE ONLY public.agent_connector_oauth_states
    ADD CONSTRAINT agent_connector_oauth_states_member_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES public.workspace_members(workspace_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.agent_connector_oauth_states
    ADD CONSTRAINT agent_connector_oauth_states_client_fkey FOREIGN KEY (client_ref) REFERENCES public.agent_connector_clients(id) ON DELETE CASCADE;

-- Connector writes and the composer

CREATE TABLE public.agent_connector_tool_allows (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    connector_id character varying(64) NOT NULL,
    tool_name character varying(64) NOT NULL,
    created_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.agent_connector_tool_allows
    ADD CONSTRAINT agent_connector_tool_allows_pkey PRIMARY KEY (workspace_id, user_id, connector_id, tool_name);

ALTER TABLE ONLY public.agent_connector_tool_allows
    ADD CONSTRAINT agent_connector_tool_allows_member_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES public.workspace_members(workspace_id, user_id) ON DELETE CASCADE;

ALTER TABLE public.agent_chats
    ADD COLUMN connectors_off jsonb DEFAULT '[]'::jsonb NOT NULL,
    ADD CONSTRAINT ck_agent_chats_connectors_off CHECK (jsonb_typeof(connectors_off) = 'array');

-- runner_start_requests
-- One row while a requested runner execution has not yet taken the drain lock, so
-- API instances that wake the runner in that window do not start duplicates.
CREATE TABLE public.runner_start_requests (
    id smallint NOT NULL,
    mode character varying(16) NOT NULL,
    requested_at timestamp with time zone NOT NULL,
    CONSTRAINT runner_start_requests_singleton CHECK (id = 1)
);

ALTER TABLE ONLY public.runner_start_requests
    ADD CONSTRAINT runner_start_requests_pkey PRIMARY KEY (id);

-- traffic_snapshot_staleness
-- A custom Traffic window a sync made out of date is marked, not re-projected on every
-- sync; reads treat it as missing and the range request projects it again.
ALTER TABLE public.traffic_snapshots ADD COLUMN stale_since timestamp with time zone;

-- project_deletion_requests
-- A deleted project is hidden at once; the runner removes its rows in batches and then the
-- row itself, because one cascading delete of a large crawl outlives the statement timeout.
ALTER TABLE public.projects ADD COLUMN deletion_requested_at timestamp with time zone;
CREATE INDEX ix_projects_deletion_requested ON public.projects (deletion_requested_at)
  WHERE deletion_requested_at IS NOT NULL;

-- analysis_deletion_cascades
-- Project deletion removes site_page_analyses in batches, so a batch can hold an analysis whose
-- revision or commerce observation sits in a later batch. Rows that point at an analysis go
-- with it.
ALTER TABLE public.site_page_analyses
  DROP CONSTRAINT site_page_analyses_supersedes_analysis_id_fkey,
  ADD CONSTRAINT site_page_analyses_supersedes_analysis_id_fkey FOREIGN KEY (supersedes_analysis_id)
    REFERENCES public.site_page_analyses(id) ON DELETE CASCADE;
ALTER TABLE public.commerce_product_observations
  DROP CONSTRAINT commerce_product_observations_source_analysis_id_fkey,
  ADD CONSTRAINT commerce_product_observations_source_analysis_id_fkey FOREIGN KEY (source_analysis_id)
    REFERENCES public.site_page_analyses(id) ON DELETE CASCADE;
