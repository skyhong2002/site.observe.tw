-- Preserve the original trial deadline/budget as history; production is explicitly authorized.
ALTER TABLE collector_rate_trials ADD COLUMN production_at DATETIME(3) NULL;
