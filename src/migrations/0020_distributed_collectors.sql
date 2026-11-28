ALTER TABLE sends ADD COLUMN node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
 ADD COLUMN permit_at DATETIME(3) NULL,
 ADD KEY collector_usage (node_id,at), ADD KEY collector_pending (node_id,outcome);
UPDATE sends s LEFT JOIN contributor_jobs j ON j.send_id=s.id SET s.node_id=COALESCE(j.source_node,
 JSON_VALUE(s.response_meta,'$.sourceNode'),IF(JSON_VALUE(s.response_meta,'$.egressRoute')='direct','local',NULL));
CREATE TABLE collector_control (
 id TINYINT PRIMARY KEY, mode VARCHAR(24) NOT NULL DEFAULT 'legacy-drain',
 activated_at DATETIME(3) NULL, expires_at DATETIME(3) NULL, promoted_at DATETIME(3) NULL
);
INSERT INTO collector_control (id) VALUES (1);
CREATE TABLE collector_backoff (
 node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 phase VARCHAR(16) NOT NULL, refusals INT NOT NULL DEFAULT 0, successes INT NOT NULL DEFAULT 0,
 http_status INT NULL,retry_source VARCHAR(24) NULL,next_attempt_at DATETIME NULL,
 provider_retry_at DATETIME NULL,last_refused_at DATETIME NULL,updated_at DATETIME NOT NULL
);
CREATE TABLE collector_holds (
 scope_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 reason VARCHAR(128) NOT NULL, until_at DATETIME(3) NULL, created_at DATETIME(3) NOT NULL,
 cleared_at DATETIME(3) NULL
);
CREATE TABLE collector_groups (
 node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 group_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 hourly_limit INT NOT NULL, KEY group_id (group_id)
);
CREATE TABLE collector_claims (
 domain VARCHAR(253) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 send_id INT NULL, until_at DATETIME(3) NOT NULL, affinity TINYINT NOT NULL DEFAULT 0
);
