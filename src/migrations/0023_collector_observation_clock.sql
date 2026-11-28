ALTER TABLE collector_rate_nodes
  ADD COLUMN observation_paused_at DATETIME(3) NULL,
  ADD COLUMN observation_paused_ms BIGINT UNSIGNED NOT NULL DEFAULT 0;
