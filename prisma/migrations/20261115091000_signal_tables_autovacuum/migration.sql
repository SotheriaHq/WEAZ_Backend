BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.user_feed_signals SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE public.user_seen_items SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE public.market_section_signals SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE public.suggestion_signals SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE public.market_item_features SET (autovacuum_vacuum_scale_factor = 0.05);

COMMIT;
