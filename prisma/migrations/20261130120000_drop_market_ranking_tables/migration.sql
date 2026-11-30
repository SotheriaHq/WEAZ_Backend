-- WP15 (owner-approved 29 Nov 2026, run 30 Nov on SIT): the ranking profile and
-- formula tables have been inert since D-10 and nothing reads them. Back them
-- up before this runs. The ADMIN_MARKET_RANKING_PROFILE_* audit actions stay:
-- historical audit rows may name them.

DROP TABLE "MarketRankingProfile";
DROP TABLE "MarketRankingFormulaVersion";
