-- The pages with the most clicks, found without reading the search rows nobody clicked.
-- About 140 bytes per page and day with a click: 2.5 MB for 18,000 of them.
CREATE INDEX ix_search_console_page_daily_clicked ON public.search_console_page_daily
  USING btree (workspace_id, project_id, reporting_date)
  INCLUDE (url_hash, clicks)
  WHERE clicks > 0;

-- An index-only scan skips the heap only on pages a vacuum has marked all-visible. By default this
-- table waits for a fifth of its rows to change, which leaves the latest days unmarked for a week:
-- vacuum after a fixed number of new rows instead.
ALTER TABLE public.search_console_page_daily SET (
  autovacuum_vacuum_insert_scale_factor = 0,
  autovacuum_vacuum_insert_threshold = 1000
);
