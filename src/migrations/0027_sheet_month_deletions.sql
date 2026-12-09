CREATE TABLE sheet_month_deletions (
  domain VARCHAR(253) NOT NULL,
  month CHAR(6) NOT NULL,
  deleted_by VARCHAR(254) NOT NULL,
  deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (domain, month)
);
