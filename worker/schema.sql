-- Cloudflare D1 (Serverless SQLite) Schema for Stock Pulse
-- Designed to stay well below D1 Free Tier's 100,000 rows written / day limit:
--   * market_snapshots: 1 row upsert per 30-min run
--   * ticker_series: 1 row upsert per ticker (stores 420-day bars JSON + queryable SQL columns)
--   * backtest_runs: optional saved backtest history from the Dashboard

CREATE TABLE IF NOT EXISTS market_snapshots (
  id TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  market_regime TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticker_series (
  symbol TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  source TEXT NOT NULL,
  close REAL NOT NULL,
  change_pct_1d REAL,
  change_pct_20d REAL,
  rsi14 REAL,
  macd_hist REAL,
  trend TEXT,
  summary_json TEXT NOT NULL,
  bars_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backtest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  strategy TEXT NOT NULL,
  params_json TEXT NOT NULL,
  metrics_json TEXT NOT NULL
);
