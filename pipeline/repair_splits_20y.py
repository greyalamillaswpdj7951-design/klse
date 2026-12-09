"""Scan non-Yahoo 20Y daily histories for unadjusted split/consolidation jumps and repair via i3investor OriAdj=adj."""

from __future__ import annotations

import base64
import gzip
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

import requests

from pipeline.config import load_config
from pipeline.incremental_daily import _compute_daily_indicators, _d1_batch_exec, _decode_gz_tuples, _encode_gz_tuples

MYT_TZ = timezone(timedelta(hours=8))
I3_ADJ_URL = "https://klse.i3investor.com/mqtraderapi/app/stk-chart/get-price-hist"
TW_CA_URL = "https://s1.thetradewizard.com/api/v1/corporate-actions/{code}"


def _fetch_i3_adj(sym: str, sess: requests.Session) -> List[List[Any]]:
    try:
        r = sess.get(
            I3_ADJ_URL,
            params={"timeFrame": "day", "securityCode": sym, "liveDelay": "delayed", "OriAdj": "adj"},
            timeout=10,
        )
        if r.status_code != 200:
            return []
        data = r.json()
        rows = data.get("d") or []
        out: List[List[Any]] = []
        for row in rows:
            if not isinstance(row, list) or len(row) < 5:
                continue
            ts_ms = int(row[0])
            c = float(row[4] or 0)
            if c <= 0:
                continue
            dt = datetime.fromtimestamp(ts_ms / 1000, tz=MYT_TZ).strftime("%Y-%m-%d")
            o = float(row[1] or c)
            h = float(row[2] or max(o, c))
            l_val = float(row[3] or min(o, c))
            v = int(float(row[5] or 0)) if len(row) > 5 else 0
            out.append([dt, round(o, 4), round(h, 4), round(l_val, 4), round(c, 4), v])
        return sorted(out, key=lambda x: x[0])
    except Exception:
        return []


def _fetch_tw_ca_titles(sym: str, sess: requests.Session) -> List[str]:
    try:
        r = sess.get(TW_CA_URL.format(code=sym), timeout=8)
        if r.status_code != 200:
            return []
        items = r.json()
        if not isinstance(items, list):
            return []
        return [
            str(it.get("announcementTitle", ""))
            for it in items
            if any(k in str(it.get("announcementTitle", "")).lower() for k in ("consolidation", "bonus", "split", "rights"))
        ]
    except Exception:
        return []


def find_jump_dates(bars: List[List[Any]], threshold: float = 0.45) -> List[Tuple[str, float]]:
    jumps: List[Tuple[str, float]] = []
    for i in range(1, len(bars)):
        prev_c = float(bars[i - 1][4] or 0)
        cur_c = float(bars[i][4] or 0)
        if prev_c > 0 and cur_c > 0:
            pct = (cur_c - prev_c) / prev_c
            if abs(pct) >= threshold:
                jumps.append((str(bars[i][0]), round(pct * 100, 1)))
    return jumps


def main() -> None:
    db_path = Path("data/local_d1.sqlite")
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row

    rows = conn.execute(
        "SELECT symbol, source, ohlcv_gz_b64 FROM klse_history_20y WHERE source != 'yfinance'"
    ).fetchall()
    print(f"Scanning {len(rows)} non-Yahoo histories for >=45% jumps...", flush=True)

    candidates: List[Tuple[str, str, List[List[Any]], List[Tuple[str, float]]]] = []
    for r in rows:
        bars = _decode_gz_tuples(r["ohlcv_gz_b64"])
        jumps = find_jump_dates(bars, threshold=0.45)
        if jumps:
            candidates.append((r["symbol"], r["source"], bars, jumps))

    print(f"Found {len(candidates)} symbols with >=45% single-day jumps.", flush=True)
    sess = requests.Session()
    sess.headers.update({"User-Agent": "Mozilla/5.0"})

    repaired = 0
    still_flagged = 0
    now_iso = datetime.now(timezone.utc).isoformat()
    d1_stmts: List[Tuple[str, List[Any]]] = []

    for sym, src, old_bars, jumps in candidates:
        adj_bars = _fetch_i3_adj(sym, sess)
        ca_titles = _fetch_tw_ca_titles(sym, sess)
        if not adj_bars or len(adj_bars) < 60:
            still_flagged += 1
            continue

        # Merge: use i3investor adjusted bars for its coverage range, and scale older pre-i3 bars if needed
        adj_start = adj_bars[0][0]
        old_before = [b for b in old_bars if b[0] < adj_start]
        if old_before and old_bars:
            # Find overlap close ratio to splice smoothly
            overlap_old = next((b for b in old_bars if b[0] >= adj_start), None)
            if overlap_old:
                match_adj = next((b for b in adj_bars if b[0] == overlap_old[0]), adj_bars[0])
                ratio = (match_adj[4] / overlap_old[4]) if overlap_old[4] > 0 else 1.0
                if 0.02 <= ratio <= 50.0 and abs(ratio - 1.0) > 0.05:
                    old_before = [
                        [b[0], round(b[1] * ratio, 4), round(b[2] * ratio, 4), round(b[3] * ratio, 4), round(b[4] * ratio, 4), b[5]]
                        for b in old_before
                    ]

        merged = old_before + adj_bars
        new_jumps = find_jump_dates(merged, threshold=0.45)
        if len(new_jumps) < len(jumps):
            gz = _encode_gz_tuples(merged)
            ind = _compute_daily_indicators(merged)
            new_src = f"{src}+i3_adj"
            conn.execute(
                """UPDATE klse_history_20y
                   SET source=?, earliest_date=?, latest_date=?, bars_count=?, ohlcv_gz_b64=?, updated_at=?
                   WHERE symbol=?""",
                (new_src, merged[0][0], merged[-1][0], len(merged), gz, now_iso, sym),
            )
            d1_stmts.append((
                "UPDATE klse_history_20y SET source=?, earliest_date=?, latest_date=?, bars_count=?, ohlcv_gz_b64=?, updated_at=? WHERE symbol=?",
                [new_src, merged[0][0], merged[-1][0], len(merged), gz, now_iso, sym],
            ))
            if ind:
                conn.execute(
                    """UPDATE klse_universe
                       SET price=?, change_pct=?, sma20=?, sma50=?, rsi14=?, trend=?, latest_date=?, bars_count=?, data_source=?, updated_at=?
                       WHERE symbol=?""",
                    (
                        ind["price"], ind["change_pct"], ind["sma20"], ind["sma50"],
                        ind["rsi14"], ind["trend"], ind["latest_date"], ind["bars_count"], new_src, now_iso, sym,
                    ),
                )
                d1_stmts.append((
                    "UPDATE klse_universe SET price=?, change_pct=?, sma20=?, sma50=?, rsi14=?, trend=?, latest_date=?, bars_count=?, data_source=?, updated_at=? WHERE symbol=?",
                    [ind["price"], ind["change_pct"], ind["sma20"], ind["sma50"], ind["rsi14"], ind["trend"], ind["latest_date"], ind["bars_count"], new_src, now_iso, sym],
                ))
            repaired += 1
            print(f"  Repaired {sym}: jumps {len(jumps)} -> {len(new_jumps)} (CA: {len(ca_titles)})", flush=True)
        else:
            still_flagged += 1

    conn.commit()
    conn.close()
    cfg = load_config()
    if d1_stmts:
        _d1_batch_exec(cfg, d1_stmts)
    print(json.dumps({
        "scanned": len(rows),
        "jump_candidates": len(candidates),
        "repaired": repaired,
        "unchanged_or_real_jumps": still_flagged,
    }, indent=2))


if __name__ == "__main__":
    main()
