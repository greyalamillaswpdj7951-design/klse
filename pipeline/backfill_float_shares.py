"""Backfill real issued shares, free float, and insider/institution lockup for KLSE universe.

Combines:
1. Yahoo Finance (.KL defaultKeyStatistics): deduplicated floatShares, sharesOutstanding,
   heldPercentInsiders, heldPercentInstitutions.
2. TradeWizard (v1/ticker.profile.get + v1/ticker.shareholders.get): latest Bursa issuedQuantity
   and named Top-15 shareholders (catching PNB/ASB/EPF/KWAP sovereign lockup missed by Yahoo).

Writes updated columns into local SQLite (`data/local_d1.sqlite`) and remote Cloudflare D1 (`klse_universe`).
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import sqlite3
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests
import yfinance as yf
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
LOCAL_DB = ROOT / "data" / "local_d1.sqlite"

TW_HEADERS = {
    "origin": "https://www.thetradewizard.com",
    "referer": "https://www.thetradewizard.com/",
    "user-agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
}

NEW_COLS = [
    ("issued_shares", "REAL"),
    ("float_shares", "REAL"),
    ("free_float_pct", "REAL"),
    ("insider_pct", "REAL"),
    ("institution_pct", "REAL"),
    ("float_source", "TEXT"),
]

_TW_LOCAL = threading.local()


def _tw_session() -> requests.Session:
    sess = getattr(_TW_LOCAL, "sess", None)
    if sess is None:
        sess = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=16)
        sess.mount("https://", adapter)
        sess.headers.update(TW_HEADERS)
        _TW_LOCAL.sess = sess
    return sess


def fetch_tw_float_meta(sym: str) -> Dict[str, Any]:
    sess = _tw_session()
    payload = urllib.parse.quote(json.dumps({"ticker": sym}))
    issued = 0.0
    holders: List[Dict[str, Any]] = []

    for ep in ("ticker.profile.get", "ticker.shareholders.get"):
        url = f"https://s1.thetradewizard.com/v1/{ep}?input={payload}"
        try:
            r = sess.get(url, timeout=8)
            if not r.ok:
                continue
            data = (r.json().get("result") or {}).get("data")
            if ep == "ticker.profile.get" and isinstance(data, dict):
                issued = float(data.get("issuedQuantity") or 0)
            elif ep == "ticker.shareholders.get" and isinstance(data, list):
                holders = data
        except Exception:
            pass

    top_pct = sum(float(h.get("percentageValue") or 0) for h in holders if isinstance(h, dict))
    insider_pct = sum(
        float(h.get("percentageValue") or 0)
        for h in holders
        if isinstance(h, dict) and h.get("peopleType") == "Insider"
    )
    inst_pct = sum(
        float(h.get("percentageValue") or 0)
        for h in holders
        if isinstance(h, dict) and h.get("peopleType") == "Institution"
    )
    return {
        "tw_issued": issued,
        "tw_top_pct": top_pct,
        "tw_insider_pct": insider_pct,
        "tw_inst_pct": inst_pct,
        "tw_holders_count": len(holders),
    }


def fetch_yf_float_meta(sym: str, pause_s: float = 0.0) -> Dict[str, Any]:
    if pause_s > 0:
        time.sleep(pause_s)
    try:
        info = yf.Ticker(f"{sym}.KL").info or {}
        sh = float(info.get("sharesOutstanding") or 0)
        fl = float(info.get("floatShares") or 0)
        ins = info.get("heldPercentInsiders")
        inst = info.get("heldPercentInstitutions")
        return {
            "yf_issued": sh,
            "yf_float": fl,
            "yf_insider_pct": round(float(ins) * 100.0, 2) if ins is not None else None,
            "yf_inst_pct": round(float(inst) * 100.0, 2) if inst is not None else None,
        }
    except Exception:
        return {
            "yf_issued": 0.0,
            "yf_float": 0.0,
            "yf_insider_pct": None,
            "yf_inst_pct": None,
        }


def calibrate_float_record(
    sym: str,
    price: float,
    mcap_m: float,
    tw: Dict[str, Any],
    yfi: Dict[str, Any],
) -> Dict[str, Any]:
    tw_issued = float(tw.get("tw_issued") or 0)
    yf_issued = float(yfi.get("yf_issued") or 0)
    yf_float = float(yfi.get("yf_float") or 0)

    # Prefer TradeWizard latest issuedQuantity; fallback to Yahoo or MCap/Price
    est_from_mcap = (mcap_m * 1e6 / price) if (mcap_m > 0 and price > 0) else 0.0
    issued = tw_issued if tw_issued > 0 else (yf_issued if yf_issued > 0 else est_from_mcap)

    tw_top = float(tw.get("tw_top_pct") or 0)
    float_shares = 0.0
    float_source = "none"

    if yf_float > 0 and yf_issued > 0:
        yf_ratio = min(1.0, yf_float / yf_issued)
        # Catch GLIC/sovereign lockup blind spot on Yahoo Finance (e.g., Maybank 1155, Inari 0166)
        if yf_ratio > 0.80 and tw_top > 45.0:
            locked = min(88.0, tw_top)
            float_shares = issued * (1.0 - locked / 100.0)
            float_source = "tw_sovereign_cal"
        elif tw_issued > 0 and abs(tw_issued - yf_issued) / yf_issued > 0.05:
            float_shares = tw_issued * yf_ratio
            float_source = "yf_ratio+tw_issued"
        else:
            float_shares = min(issued, yf_float) if issued > 0 else yf_float
            float_source = "yfinance"
    elif tw_top > 0 and issued > 0:
        locked = min(85.0, tw_top)
        float_shares = issued * (1.0 - locked / 100.0)
        float_source = "tradewizard_est"
    elif issued > 0:
        float_shares = issued
        float_source = "issued_only"

    free_float_pct = (
        round(max(0.0, min(100.0, (float_shares / issued) * 100.0)), 2)
        if issued > 0 and float_shares > 0
        else None
    )

    insider_pct = yfi.get("yf_insider_pct")
    if (insider_pct is None or (insider_pct < 5.0 and tw_top > 45.0)) and tw.get("tw_insider_pct", 0) > 0:
        insider_pct = round(min(100.0, float(tw["tw_insider_pct"])), 2)

    inst_pct = yfi.get("yf_inst_pct")
    if inst_pct is None and tw.get("tw_inst_pct", 0) > 0:
        inst_pct = round(min(100.0, float(tw["tw_inst_pct"])), 2)

    return {
        "symbol": sym,
        "issued_shares": round(issued, 0) if issued > 0 else None,
        "float_shares": round(float_shares, 0) if float_shares > 0 else None,
        "free_float_pct": free_float_pct,
        "insider_pct": insider_pct,
        "institution_pct": inst_pct,
        "float_source": float_source,
    }


def ensure_local_columns(conn: sqlite3.Connection) -> None:
    existing = {r[1] for r in conn.execute("PRAGMA table_info(klse_universe)").fetchall()}
    for col, col_type in NEW_COLS:
        if col not in existing:
            conn.execute(f"ALTER TABLE klse_universe ADD COLUMN {col} {col_type}")
    conn.commit()


def ensure_remote_columns(post_d1) -> None:
    info = post_d1("PRAGMA table_info(klse_universe)", [])
    rows = ((info.get("result") or [{}])[0]).get("results") or []
    existing = {r.get("name") for r in rows}
    for col, col_type in NEW_COLS:
        if col not in existing:
            print(f"Adding remote D1 column klse_universe.{col} ({col_type})...", flush=True)
            post_d1(f"ALTER TABLE klse_universe ADD COLUMN {col} {col_type}", [])


def main() -> None:
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--retry-yf", action="store_true", help="Only retry rows currently using tradewizard_est/none")
    parser.add_argument("--retry-issued", action="store_true", help="Only retry rows currently using issued_only")
    args = parser.parse_args()

    load_dotenv(ROOT / ".env")
    cf_acc = os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip()
    cf_db = os.getenv("CLOUDFLARE_D1_DATABASE_ID", "").strip()
    cf_tok = os.getenv("CLOUDFLARE_API_TOKEN", "").strip()

    conn = sqlite3.connect(str(LOCAL_DB))
    conn.row_factory = sqlite3.Row
    ensure_local_columns(conn)

    if args.retry_yf:
        universe_rows = conn.execute(
            "SELECT symbol, price, mcap_m FROM klse_universe "
            "WHERE float_source IN ('tradewizard_est', 'none') "
            "ORDER BY COALESCE(mcap_m, 0) DESC"
        ).fetchall()
    elif args.retry_issued:
        universe_rows = conn.execute(
            "SELECT symbol, price, mcap_m FROM klse_universe "
            "WHERE float_source = 'issued_only' "
            "ORDER BY COALESCE(mcap_m, 0) DESC"
        ).fetchall()
    else:
        universe_rows = conn.execute(
            "SELECT symbol, price, mcap_m FROM klse_universe ORDER BY COALESCE(mcap_m, 0) DESC"
        ).fetchall()
    print(f"Loaded {len(universe_rows)} symbols from klse_universe (retry_yf={args.retry_yf}, retry_issued={args.retry_issued}).", flush=True)

    # 1. Fetch TradeWizard profile + shareholders
    t0 = time.time()
    tw_results: Dict[str, Dict[str, Any]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        futs = {pool.submit(fetch_tw_float_meta, r["symbol"]): r["symbol"] for r in universe_rows}
        done = 0
        for fut in concurrent.futures.as_completed(futs):
            sym = futs[fut]
            tw_results[sym] = fut.result()
            done += 1
            if done % 300 == 0 or done == len(universe_rows):
                print(f"  TradeWizard progress: {done}/{len(universe_rows)} ({time.time()-t0:.1f}s)", flush=True)

    # 2. Fetch Yahoo Finance floatShares & insider/inst %
    t1 = time.time()
    yf_results: Dict[str, Dict[str, Any]] = {}
    yf_workers = 2 if args.retry_yf else 8
    yf_pause = 0.25 if args.retry_yf else 0.0
    with concurrent.futures.ThreadPoolExecutor(max_workers=yf_workers) as pool:
        futs = {pool.submit(fetch_yf_float_meta, r["symbol"], yf_pause): r["symbol"] for r in universe_rows}
        done = 0
        for fut in concurrent.futures.as_completed(futs):
            sym = futs[fut]
            yf_results[sym] = fut.result()
            done += 1
            if done % 100 == 0 or done == len(universe_rows):
                print(f"  Yahoo Finance progress: {done}/{len(universe_rows)} ({time.time()-t1:.1f}s)", flush=True)

    # 3. Calibrate & update local SQLite
    now_iso = datetime.now(timezone.utc).isoformat()
    calibrated: List[Dict[str, Any]] = []
    source_counts: Dict[str, int] = {}
    for r in universe_rows:
        sym = r["symbol"]
        rec = calibrate_float_record(
            sym=sym,
            price=float(r["price"] or 0),
            mcap_m=float(r["mcap_m"] or 0),
            tw=tw_results.get(sym, {}),
            yfi=yf_results.get(sym, {}),
        )
        calibrated.append(rec)
        source_counts[rec["float_source"]] = source_counts.get(rec["float_source"], 0) + 1

    conn.executemany(
        """
        UPDATE klse_universe
        SET issued_shares=?, float_shares=?, free_float_pct=?,
            insider_pct=?, institution_pct=?, float_source=?, updated_at=?
        WHERE symbol=?
        """,
        [
            (
                c["issued_shares"],
                c["float_shares"],
                c["free_float_pct"],
                c["insider_pct"],
                c["institution_pct"],
                c["float_source"],
                now_iso,
                c["symbol"],
            )
            for c in calibrated
        ],
    )
    conn.commit()
    print(f"Local SQLite updated ({len(calibrated)} rows). Sources: {source_counts}", flush=True)

    # 4. Push to remote Cloudflare D1
    if not (cf_acc and cf_db and cf_tok):
        print("Skipping remote D1 (missing CLOUDFLARE_* credentials).")
        return

    d1_url = f"https://api.cloudflare.com/client/v4/accounts/{cf_acc}/d1/database/{cf_db}/query"
    d1_headers = {"Authorization": f"Bearer {cf_tok}", "Content-Type": "application/json"}
    d1_local = threading.local()

    def post_d1(sql: str, params: List[Any]) -> Dict[str, Any]:
        sess = getattr(d1_local, "sess", None)
        if sess is None:
            sess = requests.Session()
            sess.headers.update(d1_headers)
            d1_local.sess = sess
        for attempt in range(3):
            resp = sess.post(d1_url, json={"sql": sql, "params": params}, timeout=45)
            if resp.status_code == 429 or resp.status_code >= 500:
                time.sleep(1.0 + attempt)
                continue
            resp.raise_for_status()
            data = resp.json()
            if not data.get("success"):
                raise RuntimeError(f"D1 error: {data.get('errors')}")
            return data
        raise RuntimeError("D1 request failed")

    ensure_remote_columns(post_d1)

    # Batch 10 symbols per CASE-UPDATE (10*13 + 10 + 1 = 141? Keep 6 symbols per batch -> 6*13 + 7 = 85 params <= 100!)
    batch_size = 6
    chunks = [calibrated[i : i + batch_size] for i in range(0, len(calibrated), batch_size)]

    def upload_chunk(ch: List[Dict[str, Any]]) -> int:
        cols = ["issued_shares", "float_shares", "free_float_pct", "insider_pct", "institution_pct", "float_source"]
        set_clauses = []
        params: List[Any] = []
        for col in cols:
            whens = " ".join(["WHEN ? THEN ?"] * len(ch))
            set_clauses.append(f"{col} = CASE symbol {whens} END")
            for item in ch:
                params.extend([item["symbol"], item[col]])
        set_clauses.append("updated_at = ?")
        params.append(now_iso)
        in_phs = ",".join(["?"] * len(ch))
        params.extend([item["symbol"] for item in ch])
        sql = f"UPDATE klse_universe SET {', '.join(set_clauses)} WHERE symbol IN ({in_phs})"
        post_d1(sql, params)
        return len(ch)

    uploaded = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(upload_chunk, ch) for ch in chunks]
        for fut in concurrent.futures.as_completed(futs):
            uploaded += fut.result()
            if uploaded % 300 < batch_size or uploaded == len(calibrated):
                print(f"  Remote D1 klse_universe float updated: {uploaded}/{len(calibrated)}", flush=True)

    print("Float shares backfill COMPLETE!", flush=True)


if __name__ == "__main__":
    main()
