"""Compute S1-S4 trend stage, C1-C6 contraction-accumulation count, 16:50 tail Z-score, and quote_results sub-sectors."""

from __future__ import annotations

import json
import math
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

from pipeline.config import load_config
from pipeline.incremental_daily import _d1_batch_exec, _decode_gz_tuples

QUOTE_RESULTS_URL = "https://www.klsescreener.com/v2/screener/quote_results"


def fetch_quote_results_subsectors() -> Dict[str, Dict[str, str]]:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    }
    out: Dict[str, Dict[str, str]] = {}
    try:
        r = requests.get(QUOTE_RESULTS_URL, headers=headers, timeout=20)
        if r.status_code != 200:
            return out
        html = r.text
        for m in re.finditer(r"<tr>([\s\S]*?)<\/tr>", html):
            blk = m.group(1)
            cm = re.search(r'<td[^>]*title="Code"[^>]*>\s*([A-Z0-9]{3,8})\s*<\/td>', blk)
            if not cm:
                continue
            code = cm.group(1).strip().upper()
            catm = re.search(
                r'<td[^>]*title="Category"[^>]*><small>([^<]+)<\/small><br\/?>\s*<small[^>]*>\s*([^,<]+),\s*([^<]+)<\/small>',
                blk,
            )
            if catm:
                out[code] = {
                    "sub_sector": catm.group(1).strip(),
                    "sector": catm.group(2).strip(),
                    "market": catm.group(3).strip().upper(),
                }
    except Exception:
        pass
    return out


def compute_stage_and_c_count(bars_1d: List[List[Any]]) -> Tuple[str, int]:
    if not bars_1d or len(bars_1d) < 55:
        return "S1", 0
    closes = [float(b[4]) for b in bars_1d[-120:] if len(b) >= 6 and float(b[4]) > 0]
    vols = [float(b[5]) for b in bars_1d[-120:] if len(b) >= 6 and float(b[4]) > 0]
    if len(closes) < 55:
        return "S1", 0

    c_now = closes[-1]
    sma20 = sum(closes[-20:]) / 20.0
    sma50 = sum(closes[-50:]) / 50.0

    if sma50 > 0 and abs(sma20 - sma50) / sma50 <= 0.025:
        stage = "S1"
    elif c_now > sma20 > sma50:
        stage = "S2"
    elif sma20 > sma50 and c_now >= sma50 * 0.97:
        stage = "S3"
    elif c_now < sma20 < sma50:
        stage = "S4"
    else:
        stage = "S1"

    # Count contraction-pullback accumulation cycles over the last ~90 trading days
    c_count = 0
    in_pullback = False
    for i in range(25, len(closes)):
        avg20_c = sum(closes[i - 20:i]) / 20.0
        avg20_v = sum(vols[i - 20:i]) / 20.0
        if avg20_c <= 0 or avg20_v <= 0:
            continue
        # Contraction pullback: price near/below SMA20 with dry volume
        if closes[i] <= avg20_c * 1.01 and vols[i] < avg20_v * 0.90:
            in_pullback = True
        # Accumulation breakout bar: up close above SMA20 with volume >= 1.2x avg
        elif in_pullback and closes[i] > closes[i - 1] and closes[i] >= avg20_c and vols[i] >= avg20_v * 1.20:
            c_count += 1
            in_pullback = False

    return stage, min(6, c_count)


def compute_tail_scores(bars_30m_map: Dict[str, List[List[Any]]]) -> Dict[str, float]:
    """Compute shunfengver3-style 16:50 tail Z-score across all liquid stocks on their latest day."""
    raw: List[Dict[str, Any]] = []
    for sym, bars in bars_30m_map.items():
        if not bars or len(bars) < 4:
            continue
        latest_day = str(bars[-1][0])[:10]
        day_bars = [b for b in bars[-24:] if str(b[0])[:10] == latest_day and len(b) >= 6 and float(b[4]) > 0]
        if len(day_bars) < 3:
            continue
        open_day = float(day_bars[0][1])
        high_day = max(float(b[2]) for b in day_bars)
        low_day = min(float(b[3]) for b in day_bars)
        close_day = float(day_bars[-1][4])
        total_vol = sum(float(b[5]) for b in day_bars)
        if total_vol <= 0 or open_day <= 0:
            continue

        clv = (close_day - low_day) / (high_day - low_day) if (high_day - low_day) > 0 else 0.5
        px_prev = float(day_bars[-2][4])
        accel_30m = (close_day - px_prev) / px_prev if px_prev > 0 else 0.0
        vol_conc = float(day_bars[-1][5]) / total_vol
        day_mom = (close_day - open_day) / open_day
        raw.append({
            "symbol": sym,
            "total_vol": total_vol,
            "m": [clv, accel_30m, vol_conc, day_mom],
        })

    if not raw:
        return {}

    vols_sorted = sorted(r["total_vol"] for r in raw)
    med_vol = vols_sorted[len(vols_sorted) // 2]
    liquid = [r for r in raw if r["total_vol"] >= med_vol]
    if len(liquid) < 5:
        liquid = raw

    weights = [0.35, 0.35, 0.20, 0.10]
    n = len(liquid)
    means = [sum(r["m"][k] for r in liquid) / n for k in range(4)]
    stds = []
    for k in range(4):
        var = sum((r["m"][k] - means[k]) ** 2 for r in liquid) / n
        stds.append(math.sqrt(var) if var > 1e-12 else 1.0)

    out: Dict[str, float] = {}
    for r in liquid:
        z_sum = sum(weights[k] * ((r["m"][k] - means[k]) / stds[k]) for k in range(4))
        score = max(0.0, min(100.0, 70.0 + z_sum * 10.0))
        out[r["symbol"]] = round(score, 1)
    return out


def main() -> None:
    cfg = load_config()
    db_path = Path("data/local_d1.sqlite")
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row

    sub_map = fetch_quote_results_subsectors()
    print(f"Fetched quote_results sub-sectors: {len(sub_map)}", flush=True)

    hist20_rows = conn.execute("SELECT symbol, ohlcv_gz_b64 FROM klse_history_20y").fetchall()
    hist30_rows = conn.execute("SELECT symbol, ohlcv_gz_b64 FROM klse_history_30m").fetchall()

    stage_c_map: Dict[str, Tuple[str, int]] = {}
    for r in hist20_rows:
        bars = _decode_gz_tuples(r["ohlcv_gz_b64"])
        stage_c_map[r["symbol"]] = compute_stage_and_c_count(bars)

    bars30_map: Dict[str, List[List[Any]]] = {}
    for r in hist30_rows:
        bars30_map[r["symbol"]] = _decode_gz_tuples(r["ohlcv_gz_b64"])[-24:]
    tail_map = compute_tail_scores(bars30_map)
    print(f"Computed stage/C for {len(stage_c_map)} stocks, tail_score for {len(tail_map)} liquid stocks.", flush=True)

    now_iso = datetime.now(timezone.utc).isoformat()
    universe_syms = [r[0] for r in conn.execute("SELECT symbol FROM klse_universe").fetchall()]

    updates = []
    d1_stmts: List[Tuple[str, List[Any]]] = []
    for sym in universe_syms:
        sub = sub_map.get(sym, {}).get("sub_sector")
        stage, c_cnt = stage_c_map.get(sym, ("S1", 0))
        t_score = tail_map.get(sym)
        updates.append((sub, stage, c_cnt, t_score, now_iso, sym))
        d1_stmts.append((
            "UPDATE klse_universe SET sub_sector=COALESCE(?, sub_sector), stage=?, c_count=?, tail_score=?, updated_at=? WHERE symbol=?",
            [sub, stage, c_cnt, t_score, now_iso, sym],
        ))

    conn.executemany(
        "UPDATE klse_universe SET sub_sector=COALESCE(?, sub_sector), stage=?, c_count=?, tail_score=?, updated_at=? WHERE symbol=?",
        updates,
    )
    conn.commit()
    conn.close()

    _d1_batch_exec(cfg, d1_stmts)
    stage_dist = {}
    for st, _ in stage_c_map.values():
        stage_dist[st] = stage_dist.get(st, 0) + 1
    c_ge3 = sum(1 for _, c in stage_c_map.values() if c >= 3)
    tail_ge75 = sum(1 for v in tail_map.values() if v >= 75)
    print(json.dumps({
        "universe_updated": len(updates),
        "sub_sectors_mapped": len(sub_map),
        "stage_distribution": stage_dist,
        "c_count_ge_3": c_ge3,
        "tail_score_ge_75": tail_ge75,
    }, indent=2))


if __name__ == "__main__":
    main()
