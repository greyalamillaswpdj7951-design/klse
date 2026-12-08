"""Unit tests for ETL cleaning, indicator calculation, Antigravity fallback, D1 & S3 upload."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pandas as pd

from pipeline.agent_analyzer import MarketBrief, analyze_market_with_agent
from pipeline.config import PipelineConfig
from pipeline.fetch_and_clean import (
    _generate_synthetic_ohlcv,
    clean_ohlcv_dataframe,
    compute_indicators,
)
from pipeline.storage import upload_artifacts


def test_clean_ohlcv_removes_duplicates_nans_and_bad_prices() -> None:
    idx = pd.to_datetime(
        ["2026-10-01", "2026-10-02", "2026-10-02", "2026-10-03", "2026-10-04"]
    )
    raw = pd.DataFrame(
        {
            "Open": [100.0, 101.0, 102.0, -5.0, 103.0],
            "High": [99.0, 103.0, 104.0, 10.0, 105.0],
            "Low": [98.0, 100.0, 101.0, 1.0, 102.0],
            "Close": [101.0, 102.0, 103.5, 5.0, float("nan")],
            "Volume": [1000, 1500, 2000, 3000, 4000],
        },
        index=idx,
    )
    clean, report = clean_ohlcv_dataframe(raw)
    assert report["raw_rows"] == 5
    assert report["clean_rows"] == 2
    assert clean.loc[pd.Timestamp("2026-10-02"), "close"] == 103.5
    assert clean.loc[pd.Timestamp("2026-10-01"), "high"] >= 101.0


def test_compute_indicators_populates_expected_columns() -> None:
    raw = _generate_synthetic_ohlcv("SPY", days=120)
    clean, _ = clean_ohlcv_dataframe(raw)
    enriched = compute_indicators(clean)
    for col in ("sma20", "sma50", "rsi14", "macd", "macd_hist", "bb_upper", "atr14"):
        assert col in enriched.columns
    last_rsi = enriched["rsi14"].iloc[-1]
    assert 0 <= last_rsi <= 100


def test_agent_deterministic_fallback_validates_schema() -> None:
    summaries = [
        {
            "symbol": "SPY",
            "close": 580.0,
            "changePct1d": 0.8,
            "sma20": 575.0,
            "sma50": 565.0,
            "rsi14": 58.2,
            "trend": "UPTREND",
        }
    ]
    brief = analyze_market_with_agent(summaries, api_key="", skip_agent=True)
    validated = MarketBrief.model_validate(brief)
    assert validated.market_regime == "RISK_ON"
    assert validated.watchlist_notes[0].symbol == "SPY"


def test_upload_artifacts_writes_local_sqlite_and_mocks_d1_and_s3(
    tmp_path: Path, monkeypatch
) -> None:
    put_calls = []
    d1_sqls = []

    class FakeS3:
        def put_object(self, **kwargs):
            put_calls.append(kwargs)

    def fake_d1_query(cfg, sql, params=None):
        d1_sqls.append((sql.strip().splitlines()[0], params))
        return {"success": True, "result": [{"results": []}]}

    monkeypatch.setattr("pipeline.storage._make_s3_client", lambda cfg: FakeS3())
    monkeypatch.setattr("pipeline.storage._d1_query", fake_d1_query)

    cfg = PipelineConfig(
        symbols=["SPY"],
        cf_account_id="acc-123",
        cf_d1_database_id="db-456",
        cf_api_token="tok-789",
        s3_endpoint_url="https://fake.r2.cloudflarestorage.com",
        s3_bucket="stock-pulse-data",
        s3_access_key_id="ak",
        s3_secret_access_key="sk",
        local_data_dir=tmp_path / "data",
        state_file=tmp_path / "data" / "state.json",
    )
    latest_payload = {
        "updatedAt": "2026-12-08T00:00:00Z",
        "snapshotHash": "abc123",
        "agentBrief": {"market_regime": "RISK_ON"},
    }
    ticker_payloads = {
        "SPY": {
            "symbol": "SPY",
            "updatedAt": "2026-12-08T00:00:00Z",
            "summary": {
                "asOfDate": "2026-12-07",
                "source": "yfinance",
                "close": 721.14,
                "changePct1d": -0.95,
                "changePct20d": -1.92,
                "rsi14": 41.97,
                "macdHist": 1.35,
                "trend": "DOWNTREND",
            },
            "bars": [{"date": "2026-12-07", "close": 721.14}],
        }
    }

    res = upload_artifacts(cfg, latest_payload, ticker_payloads)
    assert res["mode"] == "cloudflare_d1+s3"
    assert res["d1_rows_written"] == 2
    assert set(res["s3_uploaded_keys"]) == {"latest.json", "tickers/SPY.json"}
    assert len(put_calls) == 2
    from pipeline.storage import _load_schema_statements
    assert len(d1_sqls) == len(_load_schema_statements()) + 2

    # Verify local SQLite mirror was populated with exact schema
    conn = sqlite3.connect(tmp_path / "data" / "local_d1.sqlite")
    row = conn.execute("SELECT symbol, close, trend FROM ticker_series").fetchone()
    conn.close()
    assert row == ("SPY", 721.14, "DOWNTREND")
