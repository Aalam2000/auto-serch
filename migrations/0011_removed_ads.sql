-- Ads that left Turbo.az. removed_at = when we decided it is gone (NULL = on sale).
-- missed = full scans in a row that did not see the ad.
ALTER TABLE ads ADD COLUMN removed_at TEXT;
ALTER TABLE ads ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ads_removed ON ads(removed_at);
