CREATE TABLE IF NOT EXISTS beta_removal (
  account_hash TEXT PRIMARY KEY,
  kept_until   INTEGER NOT NULL
);
