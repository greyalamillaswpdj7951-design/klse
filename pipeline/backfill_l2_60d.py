"""Backfill ~60 calendar days (40+ trading days) of historical L2 into klse_l2_daily via TradeWizard."""

from __future__ import annotations

import argparse
import json
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

import requests

from pipeline.config import load_config
from pipeline.incremental_daily import _d1_batch_exec, _decode_gz_tuples

MYT_TZ = timezone(timedelta(hours=8))
TW_AGG_URL = "https://s1.thetradewizard.com/v1/ticker.trades.agg"
_TL = threading.local()


def _get_sess() -> requests.Session:
    s = getattr(_TL, "sess", None)
    if s is None:
        s = requests.Session()
        s.headers.update({"User-Agent": "Mozilla/5.0"})
        adapter = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=32)
        s.mount("https://", adapter)
        _TL.sess = s
    return s


def _sf(v: Any) -> float:
    try:
        return float(v or 0)
    except Exception:
        return 0.0


def fetch_l2_for_date(sym: str, trade_date: str, price_hint: float = 0.0) -> Dict[str, Any]:
    sess = _get_sess()
    payload = json.dumps({"ticker": sym, "date": trade_date}, separators=(",", ":"))
    try:
        r = sess.get(TW_AGG_URL, params={"input": payload}, timeout=8)
        if r.status_code != 200:
            return {"has_l2": False}
        data = r.json()
        rows = (data.get("result") or {}).get("data") or []
        if not rows:
            return {"has_l2": False}

        buy_vol = sell_vol = buy_xl = sell_xl = 0.0
        buy_cnt_xl = sell_cnt_xl = 0
        buy_rm_xl = sell_rm_xl = 0.0

        for row in rows:
            p = _sf(row.get("price")) or price_hint
            b_v = _sf(row.get("buy"))
            s_v = _sf(row.get("sell"))
            b_x = _sf(row.get("buyXL")) + _sf(row.get("buyXXL"))
            s_x = _sf(row.get("sellXL")) + _sf(row.get("sellXXL"))
            buy_vol += b_v
            sell_vol += s_v
            buy_xl += b_x
            sell_xl += s_x
            buy_cnt_xl += int(_sf(row.get("buyCountXL")) + _sf(row.get("buyCountXXL")))
            sell_cnt_xl += int(_sf(row.get("sellCountXL")) + _sf(row.get("sellCountXXL")))
            buy_rm_xl += b_x * p
            sell_rm_xl += s_x * p

        tot_vol = buy_vol + sell_vol
        active_buy_ratio = round((buy_vol / tot_vol) * 100.0, 2) if tot_vol > 0 else 50.0
        smart_net_rm = round(buy_rm_xl - sell_rm_xl, 2)
        xl_tot = buy_xl + sell_xl
        churn = round(min(buy_xl, sell_xl) / max(buy_xl, sell_xl), 4) if max(buy_xl, sell_xl) > 0 else 0.0

        is_dump_trap = int(smart_net_rm < 0 and active_buy_ratio < 42.0 and sell_cnt_xl >= 2)
        is_wash_trading = int(churn >= 0.40 and xl_tot > 0)
        is_pure_buy = int(smart_net_rm > 0 and active_buy_ratio >= 55.0 and buy_cnt_xl >= 2 and not is_wash_trading)
        is_zero_banker = int(xl_tot == 0)

        if is_dump_trap:
            status = "🚨 诱多出货避雷"
        elif is_wash_trading:
            status = f"⚠️ 左手倒右手嫌疑 (對倒率 {int(round(churn * 100))}%)"
        elif is_pure_buy:
            status = "💎 纯抢筹 (XL买盘碾压)"
        elif smart_net_rm > 0:
            status = "✅ 主力净流入"
        elif smart_net_rm < 0:
            status = "🔻 主力净流出"
        else:
            status = "💤 散户盘 (无XL大单)"

        return {
            "has_l2": True,
            "smart_buy_shares": buy_xl,
            "smart_sell_shares": sell_xl,
            "smart_net_rm": smart_net_rm,
            "active_buy_ratio": active_buy_ratio,
            "buy_count_xl": buy_cnt_xl,
            "sell_count_xl": sell_cnt_xl,
            "churn": churn,
            "is_dump_trap": is_dump_trap,
            "is_wash_trading": is_wash_trading,
            "is_pure_buy": is_pure_buy,
            "status": status,
        }
    except Exception:
        return {"has_l2": False}


def get_trading_dates_60d(conn: sqlite3.Connection) -> List[str]:
    row = conn.execute("SELECT ohlcv_gz_b64 FROM klse_history_20y WHERE symbol='1155'").fetchone()
    if not row:
        return []
    bars = _decode_gz_tuples(row[0])
    cutoff = (datetime.now(MYT_TZ) - timedelta(days=60)).strftime("%Y-%m-%d")
    return sorted({str(b[0]) for b in bars if str(b[0]) >= cutoff}, reverse=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Backfill 60-day L2 history into klse_l2_daily")
    parser.add_argument("--limit", type=int, default=0, help="Limit number of stocks (0 = all)")
    parser.add_argument("--workers", type=int, default=24, help="Thread pool size")
    parser.add_argument("--skip-d1", action="store_true", help="Write local SQLite only")
    args = parser.parse_args()

    cfg = load_config()
    db_path = Path("data/local_d1.sqlite")
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row

    all_dates = get_trading_dates_60d(conn)
    existing_counts = dict(
        conn.execute("SELECT trade_date, COUNT(*) FROM klse_l2_daily GROUP BY trade_date").fetchall()
    )
    todo_dates = [d for d in all_dates if existing_counts.get(d, 0) < 500]

    stocks = conn.execute(
        "SELECT symbol, price, mcap_m, float_shares FROM klse_universe WHERE price > 0 ORDER BY COALESCE(mcap_m, 0) DESC"
    ).fetchall()
    if args.limit > 0:
        stocks = stocks[:args.limit]

    print(
        f"Trading dates (60d): {len(all_dates)} | Todo dates (<500 rows): {len(todo_dates)} | Stocks: {len(stocks)}",
        flush=True,
    )

    now_iso = datetime.now(timezone.utc).isoformat()
    total_written = 0

    for d_idx, trade_date in enumerate(todo_dates, start=1):
        t0 = time.time()
        already_syms = {
            r[0]
            for r in conn.execute("SELECT symbol FROM klse_l2_daily WHERE trade_date=?", (trade_date,)).fetchall()
        }
        batch_stocks = [s for s in stocks if s["symbol"] not in already_syms]
        if not batch_stocks:
            continue

        day_rows: List[Tuple[Any, ...]] = []
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = {
                pool.submit(fetch_l2_for_date, s["symbol"], trade_date, float(s["price"] or 0)): s
                for s in batch_stocks
            }
            for fut in as_completed(futs):
                s = futs[fut]
                l2 = fut.result()
                if not l2.get("has_l2"):
                    continue
                float_sh = s["float_shares"]
                xl_net_sh = float(l2["smart_buy_shares"]) - float(l2["smart_sell_shares"])
                xl_float_pct = round((xl_net_sh * 100.0) / float_sh, 4) if float_sh and float_sh > 0 else None
                day_rows.append((
                    s["symbol"], trade_date,
                    l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
                    l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
                    l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["status"],
                    s["mcap_m"], float_sh, xl_float_pct, now_iso,
                ))

        if day_rows:
            sql = """INSERT INTO klse_l2_daily (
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
                       xl_net_float_pct=excluded.xl_net_float_pct, updated_at=excluded.updated_at"""
            conn.executemany(sql, day_rows)
            conn.commit()
            if not args.skip_d1:
                _d1_batch_exec(cfg, [(sql, list(r)) for r in day_rows])
            total_written += len(day_rows)

        print(
            f"  [{d_idx}/{len(todo_dates)}] {trade_date}: +{len(day_rows)} L2 rows ({time.time()-t0:.1f}s)",
            flush=True,
        )

    conn.close()
    print(f"60-day L2 backfill complete! Total rows written: {total_written}", flush=True)


if __name__ == "__main__":
    main()
