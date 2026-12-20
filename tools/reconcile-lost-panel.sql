-- Only after confirming permanent loss of the node's journal, outbox and response.
-- Complete the job like a failed fetch. Preserve the charged send and all holds.
UPDATE contributor_jobs j JOIN sends s ON s.id=j.send_id AND s.node_id=j.source_node
SET j.result='{"sourceVersion":"operator-confirmed-loss","error":"fetch_failed"}',
    j.completed_at=UTC_TIMESTAMP(3), j.consumed_at=UTC_TIMESTAMP(3)
WHERE j.send_id=@lost_send_id AND j.source_node=@lost_node
  AND j.claimed_at IS NOT NULL AND j.expires_at<UTC_TIMESTAMP(3)
  AND j.completed_at IS NULL AND j.consumed_at IS NULL AND j.result IS NULL
  AND s.outcome='error' AND s.permit_at IS NOT NULL AND s.at<UTC_TIMESTAMP()-INTERVAL 15 MINUTE
  AND JSON_VALUE(s.response_meta,'$.httpClient')='xvfb';
