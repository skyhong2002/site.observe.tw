-- Neither table is a source of work for collectors.
CREATE TABLE watch_challenges (
  email VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
  domain VARCHAR(253) CHARACTER SET ascii NOT NULL,
  code CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  KEY challenge_expiry (expires_at)
);

CREATE TABLE watch_wishes (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  domain VARCHAR(253) CHARACTER SET ascii NOT NULL UNIQUE,
  email VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  requested_at DATETIME(3) NOT NULL,
  KEY wishes_by_user (email)
);

-- Lock only the requesting account's sessions while enforcing its wish limit.
CREATE INDEX sessions_email ON sessions (email);
