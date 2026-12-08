"""Persist cleaned stock datasets & AI brief to Cloudflare D1 (SQLite), optional S3/R2, and local SQLite/JSON."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional

import boto3
import requests
from botocore.config import Config as BotoConfig

from pipeline.config import PipelineConfig, ROOT_DIR


SCHEMA_PATH = ROOT_DIR / "worker" / "schema.sql"


def write_local_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )


def _load_schema_statements() -> List[str]:
    raw_sql = SCHEMA_PATH.read_text(encoding="utf-8")
    lines = [
        line for line in raw_sql.splitlines() if not line.strip().startswith("--")
    ]
    cleaned = "\n".join(lines)
    return [stmt.strip() for stmt in cleaned.split(";") if stmt.strip()]


def _upsert_local_sqlite(
    db_path: Path,
    latest_payload: Dict[str, Any],
    ticker_payloads: Dict[str, Dict[str, Any]],
) -> int:
    """Sync local SQLite mirror (`data/local_d1.sqlite`) using identical D1 schema."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    rows_written = 0
    try:
        for stmt in _load_schema_statements():
            conn.execute(stmt)

        regime = (latest_payload.get("agentBrief") or {}).get("market_regime", "NEUTRAL")
        conn.execute(
            """
            INSERT INTO market_snapshots (id, updated_at, snapshot_hash, market_regime, payload_json)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              updated_at = excluded.updated_at,
              snapshot_hash = excluded.snapshot_hash,
              market_regime = excluded.market_regime,
              payload_json = excluded.payload_json
            """,
            (
                "latest",
                latest_payload["updatedAt"],
                latest_payload["snapshotHash"],
                regime,
                json.dumps(latest_payload, ensure_ascii=False, separators=(",", ":")),
            ),
        )
        rows_written += 1

        for sym, payload in ticker_payloads.items():
            s = payload["summary"]
            conn.execute(
                """
                INSERT INTO ticker_series (
                  symbol, updated_at, as_of_date, source, close,
                  change_pct_1d, change_pct_20d, rsi14, macd_hist, trend,
                  summary_json, bars_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                  updated_at = excluded.updated_at,
                  as_of_date = excluded.as_of_date,
                  source = excluded.source,
                  close = excluded.close,
                  change_pct_1d = excluded.change_pct_1d,
                  change_pct_20d = excluded.change_pct_20d,
                  rsi14 = excluded.rsi14,
                  macd_hist = excluded.macd_hist,
                  trend = excluded.trend,
                  summary_json = excluded.summary_json,
                  bars_json = excluded.bars_json
                """,
                (
                    sym,
                    payload["updatedAt"],
                    s["asOfDate"],
                    s["source"],
                    s["close"],
                    s.get("changePct1d"),
                    s.get("changePct20d"),
                    s.get("rsi14"),
                    s.get("macdHist"),
                    s.get("trend"),
                    json.dumps(s, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(payload["bars"], ensure_ascii=False, separators=(",", ":")),
                ),
            )
            rows_written += 1

        conn.commit()
    finally:
        conn.close()
    return rows_written


def _d1_query(
    cfg: PipelineConfig, sql: str, params: Optional[List[Any]] = None
) -> Dict[str, Any]:
    """Execute a parameterized SQL statement against Cloudflare D1 REST API."""
    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{cfg.cf_account_id}"
        f"/d1/database/{cfg.cf_d1_database_id}/query"
    )
    headers = {
        "Authorization": f"Bearer {cfg.cf_api_token}",
        "Content-Type": "application/json",
    }
    body: Dict[str, Any] = {"sql": sql}
    if params:
        body["params"] = params

    resp = requests.post(url, headers=headers, json=body, timeout=30)
    resp.raise_for_status()
    data = resp.json()
    if not data.get("success"):
        raise RuntimeError(f"Cloudflare D1 query failed: {data.get('errors')}")
    return data


def _upload_to_d1(
    cfg: PipelineConfig,
    latest_payload: Dict[str, Any],
    ticker_payloads: Dict[str, Dict[str, Any]],
) -> int:
    """Ensure schema exists and upsert latest snapshot + ticker rows to Cloudflare D1."""
    for stmt in _load_schema_statements():
        _d1_query(cfg, stmt)

    rows_written = 0
    regime = (latest_payload.get("agentBrief") or {}).get("market_regime", "NEUTRAL")
    _d1_query(
        cfg,
        """
        INSERT INTO market_snapshots (id, updated_at, snapshot_hash, market_regime, payload_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          snapshot_hash = excluded.snapshot_hash,
          market_regime = excluded.market_regime,
          payload_json = excluded.payload_json
        """,
        [
            "latest",
            latest_payload["updatedAt"],
            latest_payload["snapshotHash"],
            regime,
            json.dumps(latest_payload, ensure_ascii=False, separators=(",", ":")),
        ],
    )
    rows_written += 1

    for sym, payload in ticker_payloads.items():
        s = payload["summary"]
        _d1_query(
            cfg,
            """
            INSERT INTO ticker_series (
              symbol, updated_at, as_of_date, source, close,
              change_pct_1d, change_pct_20d, rsi14, macd_hist, trend,
              summary_json, bars_json
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
              updated_at = excluded.updated_at,
              as_of_date = excluded.as_of_date,
              source = excluded.source,
              close = excluded.close,
              change_pct_1d = excluded.change_pct_1d,
              change_pct_20d = excluded.change_pct_20d,
              rsi14 = excluded.rsi14,
              macd_hist = excluded.macd_hist,
              trend = excluded.trend,
              summary_json = excluded.summary_json,
              bars_json = excluded.bars_json
            """,
            [
                sym,
                payload["updatedAt"],
                s["asOfDate"],
                s["source"],
                s["close"],
                s.get("changePct1d"),
                s.get("changePct20d"),
                s.get("rsi14"),
                s.get("macdHist"),
                s.get("trend"),
                json.dumps(s, ensure_ascii=False, separators=(",", ":")),
                json.dumps(payload["bars"], ensure_ascii=False, separators=(",", ":")),
            ],
        )
        rows_written += 1

    return rows_written


def _make_s3_client(cfg: PipelineConfig):
    kwargs: Dict[str, Any] = {
        "aws_access_key_id": cfg.s3_access_key_id,
        "aws_secret_access_key": cfg.s3_secret_access_key,
        "region_name": cfg.s3_region or "auto",
        "config": BotoConfig(signature_version="s3v4", retries={"max_attempts": 3}),
    }
    if cfg.s3_endpoint_url:
        kwargs["endpoint_url"] = cfg.s3_endpoint_url
    return boto3.client("s3", **kwargs)


def upload_artifacts(
    cfg: PipelineConfig,
    latest_payload: Dict[str, Any],
    ticker_payloads: Dict[str, Dict[str, Any]],
    *,
    local_only: bool = False,
) -> Dict[str, Any]:
    """Persist artifacts locally (JSON + SQLite D1 mirror) and push to D1 / S3."""
    write_local_json(cfg.local_data_dir / "latest.json", latest_payload)
    for sym, payload in ticker_payloads.items():
        write_local_json(cfg.local_data_dir / "tickers" / f"{sym}.json", payload)

    local_sqlite_path = cfg.local_data_dir / "local_d1.sqlite"
    local_rows = _upsert_local_sqlite(local_sqlite_path, latest_payload, ticker_payloads)

    if local_only:
        return {
            "mode": "local_only",
            "local_dir": str(cfg.local_data_dir),
            "local_sqlite": str(local_sqlite_path),
            "local_rows_written": local_rows,
        }

    targets: List[str] = []
    d1_rows = 0
    uploaded_keys: List[str] = []

    # 1. Preferred cardless backend: Cloudflare D1 REST API
    if cfg.d1_configured:
        d1_rows = _upload_to_d1(cfg, latest_payload, ticker_payloads)
        targets.append("cloudflare_d1")

    # 2. Optional S3 / Cloudflare R2 upload
    if cfg.s3_configured:
        client = _make_s3_client(cfg)
        prefix = f"{cfg.s3_prefix}/" if cfg.s3_prefix else ""

        def put_json(key: str, data: Dict[str, Any], cache_control: str) -> None:
            full_key = f"{prefix}{key}"
            client.put_object(
                Bucket=cfg.s3_bucket,
                Key=full_key,
                Body=json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                ContentType="application/json; charset=utf-8",
                CacheControl=cache_control,
            )
            uploaded_keys.append(full_key)

        put_json("latest.json", latest_payload, "public, max-age=300")
        for sym, payload in ticker_payloads.items():
            put_json(f"tickers/{sym}.json", payload, "public, max-age=600")
        targets.append("s3")

    if not targets:
        return {
            "mode": "local_fallback_no_cloud_creds",
            "local_dir": str(cfg.local_data_dir),
            "local_sqlite": str(local_sqlite_path),
            "local_rows_written": local_rows,
        }

    return {
        "mode": "+".join(targets),
        "d1_database_id": cfg.cf_d1_database_id if cfg.d1_configured else None,
        "d1_rows_written": d1_rows,
        "s3_bucket": cfg.s3_bucket if cfg.s3_configured else None,
        "s3_uploaded_keys": uploaded_keys,
        "local_sqlite": str(local_sqlite_path),
    }
