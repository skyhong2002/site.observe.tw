CREATE TABLE collector_rate_trials (
 trial_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 started_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL
);
CREATE TABLE collector_rate_nodes (
 trial_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 phase VARCHAR(24) NOT NULL DEFAULT 'observing', stage TINYINT NOT NULL DEFAULT 0,
 stage_started_at DATETIME(3) NOT NULL, stage_start_send_id BIGINT NOT NULL,
 baseline_hourly INT NOT NULL, baseline_spacing INT NOT NULL,
 request_limit INT NOT NULL DEFAULT 120, previous_useful_per_hour DOUBLE NULL,
 reason VARCHAR(128) NULL, ended_at DATETIME(3) NULL,
 PRIMARY KEY(trial_id,node_id)
);
CREATE TABLE collector_rate_events (
 id BIGINT AUTO_INCREMENT PRIMARY KEY,
 trial_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 at DATETIME(3) NOT NULL, from_stage TINYINT NOT NULL, to_stage TINYINT NOT NULL,
 action VARCHAR(24) NOT NULL, reason VARCHAR(128) NOT NULL, metrics JSON NULL,
 KEY trial_node(trial_id,node_id,id)
);
