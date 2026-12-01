-- When the ad got its current status (refused, sent, liked...). Kept by triggers,
-- so every place that changes 'status' updates it without code changes.
ALTER TABLE ads ADD COLUMN status_at TEXT;

-- Old ads: best guess. AI-reviewed -> time of the last review, otherwise when first seen.
UPDATE ads SET status_at = COALESCE(
  CASE WHEN status != 'filtered_out' AND status != 'new'
       THEN (SELECT MAX(created_at) FROM reviews r WHERE r.ad_id = ads.id) END,
  first_seen);

CREATE INDEX ads_status_at ON ads(status_at);

CREATE TRIGGER ads_status_at_insert AFTER INSERT ON ads
BEGIN
  UPDATE ads SET status_at = NEW.first_seen WHERE id = NEW.id;
END;

CREATE TRIGGER ads_status_at_update AFTER UPDATE OF status ON ads
WHEN NEW.status IS NOT OLD.status
BEGIN
  UPDATE ads SET status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;
