"""Daily lightweight incremental ETL for the full KLSE universe (1,410 tickers).

Designed to run after Bursa Malaysia close (~17:50 MYT) in ~2-4 minutes:
1. Fetches only the latest few days of 1D & 30m bars from KLSE Screener UDF (not 20Y full backfill).
2. Merges new bars into existing gzipped blobs in `klse_history_20y` and `klse_history_30m`.
3. Recomputes latest price, change_pct, SMA20, SMA50, RSI14, trend in `klse_universe`.
4. Refreshes TradeWizard L2 smart-money snapshot (`klse_l2_agg`) and archives a daily row into `klse_l2_daily`.
5. Flags potential unadjusted corporate action price jumps (>40% single-day move).
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
import os
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

from pipeline.backfill_l2_and_30m import _fetch_l2_for_stock
from pipeline.config import PipelineConfig, load_config
from pipeline.storage import _d1_query

MYT_TZ = timezone(timedelta(hours=8))
UDF_HISTORY_URL = "https://mobapp.klsescreener.com/v2/trading_view/history"
_THREAD_LOCAL = threading.local()


def _get_session() -> requests.Session:
    sess = getattr(_THREAD_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update({"User-Agent": "stock-pulse-incremental/1.0"})
        _THREAD_LOCAL.session = sess
    return sess


def _decode_gz_tuples(b64_str: str) -> List[List[Any]]:
    if not b64_str:
        return []
    raw = gzip.decompress(base64.b64decode(b64_str))
    data = json.loads(raw.decode("utf-8"))
    return data if isinstance(data, list) else []


def _encode_gz_tuples(rows: List[List[Any]]) -> str:
    raw = json.dumps(rows, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(gzip.compress(raw, compresslevel=6)).decode("ascii")


def _fetch_udf_recent(
    symbol: str, resolution: str, countback: int
) -> List[List[Any]]:
    now_ts = int(time.time())
    days_back = 14 if resolution == "D" else 10
    from_ts = now_ts - days_back * 86400
    sess = _get_session()
    try:
        resp = sess.get(
            UDF_HISTORY_URL,
            params={
                "symbol": symbol,
                "resolution": resolution,
                "from": from_ts,
                "to": now_ts,
                "countback": countback,
            },
            timeout=10,
        )
        if resp.status_code != 200:
            return []
        data = resp.json()
        if not isinstance(data, dict) or data.get("s") != "ok":
            return []
        ts_list = data.get("t") or []
        o_list = data.get("o") or []
        h_list = data.get("h") or []
        l_list = data.get("l") or []
        c_list = data.get("c") or []
        v_list = data.get("v") or []
        out: List[List[Any]] = []
        for i in range(len(ts_list)):
            c = float(c_list[i] or 0)
            if c <= 0:
                continue
            dt = datetime.fromtimestamp(int(ts_list[i]), tz=MYT_TZ)
            t_str = (
                dt.strftime("%Y-%m-%d")
                if resolution == "D"
                else dt.strftime("%Y-%m-%d %H:%M")
            )
            o = float(o_list[i] or c)
            h = float(h_list[i] or max(o, c))
            l_val = float(l_list[i] or min(o, c))
            v = int(float(v_list[i] or 0))
            out.append([t_str, round(o, 4), round(h, 4), round(l_val, 4), round(c, 4), v])
        return out
    except Exception:
        return []


def _merge_tuple_series(
    existing: List[List[Any]], incoming: List[List[Any]], max_keep: int = 7000
) -> Tuple[List[List[Any]], bool]:
    if not incoming:
        return existing, False
    by_key: Dict[str, List[Any]] = {str(r[0]): r for r in existing if r and len(r) >= 5}
    changed = False
    for r in incoming:
        k = str(r[0])
        if k not in by_key or by_key[k] != r:
            by_key[k] = r
            changed = True
    if not changed:
        return existing, False
    merged = sorted(by_key.values(), key=lambda x: str(x[0]))
    if len(merged) > max_keep:
        merged = merged[-max_keep:]
    return merged, True


def _compute_daily_indicators(bars: List[List[Any]]) -> Dict[str, Any]:
    closes = [float(b[4]) for b in bars if len(b) >= 5 and float(b[4]) > 0]
    if not closes:
        return {}
    price = closes[-1]
    prev = closes[-2] if len(closes) >= 2 else price
    chg_pct = round(((price - prev) / prev) * 100, 2) if prev > 0 else 0.0
    sma20 = round(sum(closes[-20:]) / 20, 4) if len(closes) >= 20 else None
    sma50 = round(sum(closes[-50:]) / 50, 4) if len(closes) >= 50 else None

    rsi14 = None
    if len(closes) >= 15:
        gains = []
        losses = []
        for i in range(1, len(closes)):
            diff = closes[i] - closes[i - 1]
            gains.append(max(diff, 0.0))
            losses.append(max(-diff, 0.0))
        avg_g = sum(gains[:14]) / 14
        avg_l = sum(losses[:14]) / 14
        for i in range(14, len(gains)):
            avg_g = (avg_g * 13 + gains[i]) / 14
            avg_l = (avg_l * 13 + losses[i]) / 14
        if avg_l == 0:
            rsi14 = 100.0
        else:
            rs = avg_g / avg_l
            rsi14 = round(100.0 - (100.0 / (1.0 + rs)), 2)

    trend = "CONSOLIDATION"
    if sma20 is not None and sma50 is not None:
        if price > sma20 > sma50:
            trend = "UPTREND"
        elif price < sma20 < sma50:
            trend = "DOWNTREND"

    jump_flag = abs(chg_pct) >= 40.0
    return {
        "price": round(price, 4),
        "change_pct": chg_pct,
        "sma20": sma20,
        "sma50": sma50,
        "rsi14": rsi14,
        "trend": trend,
        "latest_date": str(bars[-1][0]),
        "bars_count": len(bars),
        "jump_flag": jump_flag,
    }


def _sql_lit(v: Any) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v).replace("'", "''")
    return f"'{s}'"


def _render_sql(sql: str, params: List[Any]) -> str:
    out = []
    idx = 0
    for ch in sql:
        if ch == "?" and idx < len(params):
            out.append(_sql_lit(params[idx]))
            idx += 1
        else:
            out.append(ch)
    return "".join(out).strip().rstrip(";") + ";"


def _d1_batch_exec(cfg: PipelineConfig, statements: List[Tuple[str, List[Any]]]) -> None:
    if not cfg.d1_configured or not statements:
        return
    import subprocess
    import tempfile

    rendered_pairs = [(s, p, _render_sql(s, p)) for s, p in statements]
    small_sql = [r for _, _, r in rendered_pairs if len(r.encode("utf-8")) <= 90_000]
    large_stmts = [(s, p) for s, p, r in rendered_pairs if len(r.encode("utf-8")) > 90_000]
    wrangler_cfg = Path("worker/wrangler.toml")
    if wrangler_cfg.exists() and small_sql:
        chunks: List[str] = []
        cur: List[str] = []
        cur_bytes = 0
        for line in small_sql:
            lb = len(line.encode("utf-8")) + 1
            if cur and cur_bytes + lb > 450_000:
                chunks.append("\n".join(cur))
                cur = [line]
                cur_bytes = lb
            else:
                cur.append(line)
                cur_bytes += lb
        if cur:
            chunks.append("\n".join(cur))

        all_ok = True
        env = {
            **os.environ,
            "CLOUDFLARE_ACCOUNT_ID": cfg.cf_account_id,
            "CLOUDFLARE_API_TOKEN": cfg.cf_api_token,
        }
        for chunk_sql in chunks:
            tmp_path = None
            try:
                with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False, encoding="utf-8") as f:
                    f.write(chunk_sql)
                    tmp_path = f.name
                proc = subprocess.run(
                    [
                        "npx", "--prefix", "worker", "wrangler", "d1", "execute",
                        "stock-pulse-db", "--remote", "--config", "worker/wrangler.toml",
                        "--file", tmp_path,
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                if proc.returncode != 0:
                    all_ok = False
                    break
            except Exception:
                all_ok = False
                break
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    os.remove(tmp_path)
        if all_ok:
            if large_stmts:
                with ThreadPoolExecutor(max_workers=8) as pool:
                    futs = [pool.submit(_d1_query, cfg, sql, params) for sql, params in large_stmts]
                    for fut in as_completed(futs):
                        fut.result()
            return

    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(_d1_query, cfg, sql, params) for sql, params in statements]
        for fut in as_completed(futs):
            fut.result()


def run_incremental(
    *,
    limit: int = 0,
    workers: int = 8,
    skip_30m: bool = False,
    skip_l2: bool = False,
    dry_run: bool = False,
) -> Dict[str, Any]:
    cfg = load_config()
    db_path = Path("data/local_d1.sqlite")
    if not db_path.exists():
        raise FileNotFoundError("data/local_d1.sqlite not found; run initial backfill first.")

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    universe_rows = conn.execute(
        "SELECT symbol, stock_name, price, mcap_m, float_shares FROM klse_universe ORDER BY COALESCE(mcap_m, 0) DESC"
    ).fetchall()
    if limit > 0:
        universe_rows = universe_rows[:limit]

    hist20_map = {
        r["symbol"]: r["ohlcv_gz_b64"]
        for r in conn.execute("SELECT symbol, ohlcv_gz_b64 FROM klse_history_20y").fetchall()
    }
    hist30_map = {} if skip_30m else {
        r["symbol"]: r["ohlcv_gz_b64"]
        for r in conn.execute("SELECT symbol, ohlcv_gz_b64 FROM klse_history_30m").fetchall()
    }

    now_iso = datetime.now(timezone.utc).isoformat()
    today_myt = datetime.now(MYT_TZ).strftime("%Y-%m-%d")

    def process_one(row: sqlite3.Row) -> Dict[str, Any]:
        sym = row["symbol"]
        price_hint = float(row["price"] or 0)
        res: Dict[str, Any] = {"symbol": sym, "updated_20y": False, "updated_30m": False, "l2": None, "ind": None}

        # 1. Recent 1D bars
        recent_1d = _fetch_udf_recent(sym, "D", 7)
        if recent_1d and sym in hist20_map:
            existing_1d = _decode_gz_tuples(hist20_map[sym])
            merged_1d, changed_1d = _merge_tuple_series(existing_1d, recent_1d, max_keep=6500)
            if changed_1d:
                res["updated_20y"] = True
                res["gz_20y"] = _encode_gz_tuples(merged_1d)
                res["earliest_date"] = str(merged_1d[0][0])
                res["latest_date"] = str(merged_1d[-1][0])
                res["bars_20y"] = len(merged_1d)
                res["ind"] = _compute_daily_indicators(merged_1d)

        # 2. Recent 30m bars
        if not skip_30m and sym in hist30_map:
            recent_30m = _fetch_udf_recent(sym, "30", 40)
            if recent_30m:
                existing_30m = _decode_gz_tuples(hist30_map[sym])
                merged_30m, changed_30m = _merge_tuple_series(existing_30m, recent_30m, max_keep=6500)
                if changed_30m:
                    res["updated_30m"] = True
                    res["gz_30m"] = _encode_gz_tuples(merged_30m)
                    res["earliest_30m"] = str(merged_30m[0][0])
                    res["latest_30m"] = str(merged_30m[-1][0])
                    res["bars_30m"] = len(merged_30m)

        # 3. L2 snapshot
        if not skip_l2:
            l2 = _fetch_l2_for_stock(sym, price_hint=price_hint)
            if l2 and l2.get("has_l2"):
                res["l2"] = l2
                res["mcap_m"] = row["mcap_m"]
                res["float_shares"] = row["float_shares"]

        return res

    results: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futs = [pool.submit(process_one, r) for r in universe_rows]
        for fut in as_completed(futs):
            results.append(fut.result())

    updated_20y_cnt = sum(1 for r in results if r["updated_20y"])
    updated_30m_cnt = sum(1 for r in results if r["updated_30m"])
    l2_cnt = sum(1 for r in results if r["l2"])
    jump_alerts = [
        {"symbol": r["symbol"], "change_pct": r["ind"]["change_pct"]}
        for r in results
        if r.get("ind") and r["ind"].get("jump_flag")
    ]

    if not dry_run:
        d1_stmts: List[Tuple[str, List[Any]]] = []
        for r in results:
            sym = r["symbol"]
            if r["updated_20y"]:
                ind = r["ind"] or {}
                conn.execute(
                    """UPDATE klse_history_20y
                       SET earliest_date=?, latest_date=?, bars_count=?, ohlcv_gz_b64=?, updated_at=?
                       WHERE symbol=?""",
                    (r["earliest_date"], r["latest_date"], r["bars_20y"], r["gz_20y"], now_iso, sym),
                )
                if ind:
                    conn.execute(
                        """UPDATE klse_universe
                           SET price=?, change_pct=?, sma20=?, sma50=?, rsi14=?, trend=?, latest_date=?, bars_count=?, updated_at=?
                           WHERE symbol=?""",
                        (
                            ind["price"], ind["change_pct"], ind["sma20"], ind["sma50"],
                            ind["rsi14"], ind["trend"], ind["latest_date"], ind["bars_count"], now_iso, sym
                        ),
                    )
                    d1_stmts.append((
                        "UPDATE klse_universe SET price=?, change_pct=?, sma20=?, sma50=?, rsi14=?, trend=?, latest_date=?, bars_count=?, updated_at=? WHERE symbol=?",
                        [ind["price"], ind["change_pct"], ind["sma20"], ind["sma50"], ind["rsi14"], ind["trend"], ind["latest_date"], ind["bars_count"], now_iso, sym],
                    ))
                d1_stmts.append((
                    "UPDATE klse_history_20y SET earliest_date=?, latest_date=?, bars_count=?, ohlcv_gz_b64=?, updated_at=? WHERE symbol=?",
                    [r["earliest_date"], r["latest_date"], r["bars_20y"], r["gz_20y"], now_iso, sym],
                ))

            if r["updated_30m"]:
                conn.execute(
                    """UPDATE klse_history_30m
                       SET earliest_time=?, latest_time=?, bars_count=?, ohlcv_gz_b64=?, updated_at=?
                       WHERE symbol=?""",
                    (r["earliest_30m"], r["latest_30m"], r["bars_30m"], r["gz_30m"], now_iso, sym),
                )
                d1_stmts.append((
                    "UPDATE klse_history_30m SET earliest_time=?, latest_time=?, bars_count=?, ohlcv_gz_b64=?, updated_at=? WHERE symbol=?",
                    [r["earliest_30m"], r["latest_30m"], r["bars_30m"], r["gz_30m"], now_iso, sym],
                ))

            if r["l2"]:
                l2 = r["l2"]
                float_sh = r.get("float_shares")
                xl_net_sh = float(l2["smart_buy_shares"]) - float(l2["smart_sell_shares"])
                xl_float_pct = round((xl_net_sh * 100.0) / float_sh, 4) if float_sh and float_sh > 0 else None
                conn.execute(
                    """INSERT INTO klse_l2_agg (
                         symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm,
                         active_buy_ratio, buy_count_xl, sell_count_xl, churn,
                         is_dump_trap, is_wash_trading, is_pure_buy, is_zero_banker, status, rows_json, updated_at
                       ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(symbol) DO UPDATE SET
                         has_l2=1, smart_buy_shares=excluded.smart_buy_shares, smart_sell_shares=excluded.smart_sell_shares,
                         smart_net_rm=excluded.smart_net_rm, active_buy_ratio=excluded.active_buy_ratio,
                         buy_count_xl=excluded.buy_count_xl, sell_count_xl=excluded.sell_count_xl, churn=excluded.churn,
                         is_dump_trap=excluded.is_dump_trap, is_wash_trading=excluded.is_wash_trading,
                         is_pure_buy=excluded.is_pure_buy, is_zero_banker=excluded.is_zero_banker,
                         status=excluded.status, rows_json=excluded.rows_json, updated_at=excluded.updated_at""",
                    (
                        sym, l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
                        l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
                        l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["is_zero_banker"],
                        l2["status"], l2["rows_json"], now_iso,
                    ),
                )
                conn.execute(
                    """INSERT INTO klse_l2_daily (
                         symbol, trade_date, smart_buy_shares, smart_sell_shares, smart_net_rm,
                         active_buy_ratio, buy_count_xl, sell_count_xl, churn,
                         is_dump_trap, is_wash_trading, is_pure_buy, status,
                         mcap_m, float_shares, xl_net_float_pct, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(symbol, trade_date) DO UPDATE SET
                         smart_buy_shares=excluded.smart_buy_shares, smart_sell_shares=excluded.smart_sell_shares,
                         smart_net_rm=excluded.smart_net_rm, active_buy_ratio=excluded.active_buy_ratio,
                         buy_count_xl=excluded.buy_count_xl, sell_count_xl=excluded.sell_count_xl,
                         churn=excluded.churn, is_dump_trap=excluded.is_dump_trap,
                         is_wash_trading=excluded.is_wash_trading, is_pure_buy=excluded.is_pure_buy,
                         status=excluded.status, mcap_m=excluded.mcap_m, float_shares=excluded.float_shares,
                         xl_net_float_pct=excluded.xl_net_float_pct, updated_at=excluded.updated_at""",
                    (
                        sym, today_myt, l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
                        l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
                        l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["status"],
                        r.get("mcap_m"), float_sh, xl_float_pct, now_iso,
                    ),
                )
                d1_stmts.append((
                    """INSERT INTO klse_l2_daily (
                         symbol, trade_date, smart_buy_shares, smart_sell_shares, smart_net_rm,
                         active_buy_ratio, buy_count_xl, sell_count_xl, churn,
                         is_dump_trap, is_wash_trading, is_pure_buy, status,
                         mcap_m, float_shares, xl_net_float_pct, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(symbol, trade_date) DO UPDATE SET
                         smart_buy_shares=excluded.smart_buy_shares, smart_sell_shares=excluded.smart_sell_shares,
                         smart_net_rm=excluded.smart_net_rm, active_buy_ratio=excluded.active_buy_ratio,
                         buy_count_xl=excluded.buy_count_xl, sell_count_xl=excluded.sell_count_xl,
                         churn=excluded.churn, is_dump_trap=excluded.is_dump_trap,
                         is_wash_trading=excluded.is_wash_trading, is_pure_buy=excluded.is_pure_buy,
                         status=excluded.status, mcap_m=excluded.mcap_m, float_shares=excluded.float_shares,
                         xl_net_float_pct=excluded.xl_net_float_pct, updated_at=excluded.updated_at""",
                    [
                        sym, today_myt, l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
                        l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
                        l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["status"],
                        r.get("mcap_m"), float_sh, xl_float_pct, now_iso,
                    ],
                ))
        conn.commit()
        if d1_stmts:
            _d1_batch_exec(cfg, d1_stmts)

    conn.close()
    return {
        "evaluated": len(results),
        "updated_20y": updated_20y_cnt,
        "updated_30m": updated_30m_cnt,
        "l2_refreshed": l2_cnt,
        "jump_alerts": jump_alerts,
        "dry_run": dry_run,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Daily incremental ETL for KLSE universe")
    parser.add_argument("--limit", type=int, default=0, help="Limit number of tickers (0 = all)")
    parser.add_argument("--workers", type=int, default=8, help="Concurrent worker threads")
    parser.add_argument("--skip-30m", action="store_true", help="Skip 30m K-line incremental merge")
    parser.add_argument("--skip-l2", action="store_true", help="Skip L2 snapshot refresh")
    parser.add_argument("--dry-run", action="store_true", help="Fetch and compute without writing DB")
    args = parser.parse_args()
    summary = run_incremental(
        limit=args.limit,
        workers=args.workers,
        skip_30m=args.skip_30m,
        skip_l2=args.skip_l2,
        dry_run=args.dry_run,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
