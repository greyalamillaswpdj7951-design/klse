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

CREATE TABLE IF NOT EXISTS klse_universe (
  symbol TEXT PRIMARY KEY,
  stock_name TEXT NOT NULL,
  company_name TEXT,
  market TEXT,
  sector TEXT,
  syariah INTEGER NOT NULL DEFAULT 0,
  price REAL,
  change_pct REAL,
  week_52 TEXT,
  volume INTEGER,
  eps REAL,
  dps REAL,
  nta REAL,
  pe REAL,
  dy REAL,
  roe REAL,
  ptbv REAL,
  mcap_m REAL,
  rsi14 REAL,
  sma20 REAL,
  sma50 REAL,
  trend TEXT,
  bars_count INTEGER DEFAULT 0,
  earliest_date TEXT,
  latest_date TEXT,
  data_source TEXT,
  issued_shares REAL,
  float_shares REAL,
  free_float_pct REAL,
  insider_pct REAL,
  institution_pct REAL,
  float_source TEXT,
  sub_sector TEXT,
  stage TEXT,
  c_count INTEGER DEFAULT 0,
  tail_score REAL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_klse_universe_filter
  ON klse_universe (market, syariah, trend, rsi14);

CREATE TABLE IF NOT EXISTS klse_history_20y (
  symbol TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  earliest_date TEXT NOT NULL,
  latest_date TEXT NOT NULL,
  bars_count INTEGER NOT NULL,
  ohlcv_gz_b64 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS klse_l2_agg (
  symbol TEXT PRIMARY KEY,
  has_l2 INTEGER NOT NULL DEFAULT 0,
  smart_buy_shares REAL DEFAULT 0,
  smart_sell_shares REAL DEFAULT 0,
  smart_net_rm REAL DEFAULT 0,
  active_buy_ratio REAL DEFAULT 50,
  buy_count_xl INTEGER DEFAULT 0,
  sell_count_xl INTEGER DEFAULT 0,
  churn REAL DEFAULT 0,
  is_dump_trap INTEGER NOT NULL DEFAULT 0,
  is_wash_trading INTEGER NOT NULL DEFAULT 0,
  is_pure_buy INTEGER NOT NULL DEFAULT 0,
  is_zero_banker INTEGER NOT NULL DEFAULT 1,
  status TEXT,
  rows_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_klse_l2_filter
  ON klse_l2_agg (has_l2, is_dump_trap, is_pure_buy, smart_net_rm);

CREATE TABLE IF NOT EXISTS klse_history_30m (
  symbol TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  earliest_time TEXT NOT NULL,
  latest_time TEXT NOT NULL,
  bars_count INTEGER NOT NULL,
  ohlcv_gz_b64 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS klse_l2_daily (
  symbol TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  smart_buy_shares REAL DEFAULT 0,
  smart_sell_shares REAL DEFAULT 0,
  smart_net_rm REAL DEFAULT 0,
  active_buy_ratio REAL DEFAULT 50,
  buy_count_xl INTEGER DEFAULT 0,
  sell_count_xl INTEGER DEFAULT 0,
  churn REAL DEFAULT 0,
  is_dump_trap INTEGER NOT NULL DEFAULT 0,
  is_wash_trading INTEGER NOT NULL DEFAULT 0,
  is_pure_buy INTEGER NOT NULL DEFAULT 0,
  status TEXT,
  mcap_m REAL,
  float_shares REAL,
  xl_net_float_pct REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, trade_date)
);

CREATE INDEX IF NOT EXISTS idx_klse_l2_daily_date
  ON klse_l2_daily (trade_date, is_pure_buy, smart_net_rm);

CREATE TABLE IF NOT EXISTS watchlist (
  symbol TEXT PRIMARY KEY,
  notes TEXT,
  alert_enabled INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  message_zh TEXT NOT NULL,
  delivered_channel TEXT
);

CREATE INDEX IF NOT EXISTS idx_alert_logs_date
  ON alert_logs (trade_date, symbol);

