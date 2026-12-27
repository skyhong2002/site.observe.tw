-- Append-only audit trail. A NULL event restores the normal estimate for this site/month.
CREATE TABLE taiwan_share_overrides (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  domain VARCHAR(253) NOT NULL,
  month CHAR(6) NOT NULL,
  share DOUBLE NULL CHECK (share IS NULL OR share BETWEEN 0 AND 1),
  updated_by VARCHAR(255) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY by_domain (domain, month, id),
  KEY by_month (month, domain, id)
);
