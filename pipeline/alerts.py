"""Post-market alert evaluator & notifier (D1 alert_logs + optional Telegram/Webhook)."""

from __future__ import annotations

import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List

import requests

from pipeline.config import load_config
from pipeline.storage import _d1_query

MYT_TZ = timezone(timedelta(hours=8))


def evaluate_alerts(db_path: Path = Path("data/local_d1.sqlite")) -> List[Dict[str, Any]]:
    cfg = load_config()
    conn = None
    if db_path.exists():
        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
    elif not cfg.d1_configured:
        return []

    def _query(sql: str) -> List[Dict[str, Any]]:
        if conn is not None:
            return [dict(r) for r in conn.execute(sql).fetchall()]
        res = _d1_query(cfg, sql)
        return (res.get("result") or [{}])[0].get("results") or []

    today_myt = datetime.now(MYT_TZ).strftime("%Y-%m-%d")
    alerts: List[Dict[str, Any]] = []

    # 1. Watchlist dump-trap / strong-buy alerts
    wl_rows = _query(
        """SELECT w.symbol, u.stock_name, u.price, u.change_pct, u.rsi14,
                  l.is_dump_trap, l.is_pure_buy, l.smart_net_rm, l.active_buy_ratio
           FROM watchlist w
           JOIN klse_universe u ON w.symbol = u.symbol
           LEFT JOIN klse_l2_agg l ON w.symbol = l.symbol
           WHERE w.alert_enabled = 1"""
    )

    for r in wl_rows:
        if r.get("is_dump_trap"):
            alerts.append({
                "trade_date": today_myt,
                "symbol": r["symbol"],
                "alert_type": "WATCHLIST_DUMP_TRAP",
                "severity": "HIGH",
                "message_zh": f"⚠️ 自选股 {r['symbol']} {r['stock_name']} 触发 L2 诱多/出货陷阱（主动买 {float(r['active_buy_ratio'] or 0):.1f}%，净额 RM {float(r['smart_net_rm'] or 0):,.0f}）。",
            })
        elif r.get("is_pure_buy"):
            alerts.append({
                "trade_date": today_myt,
                "symbol": r["symbol"],
                "alert_type": "WATCHLIST_PURE_BUY",
                "severity": "INFO",
                "message_zh": f"🎯 自选股 {r['symbol']} {r['stock_name']} 录得 L2 纯抢筹（净买 RM {float(r['smart_net_rm'] or 0):,.0f}，主动买 {float(r['active_buy_ratio'] or 0):.1f}%）。",
            })

    # 2. Top market low-float pure-buy movers (price >= 0.20 to exclude penny noise)
    top_rows = _query(
        """SELECT u.symbol, u.stock_name, u.price, u.change_pct, u.free_float_pct,
                  l.smart_net_rm, l.active_buy_ratio,
                  CASE WHEN u.float_shares > 0 THEN ((l.smart_buy_shares - l.smart_sell_shares) * 100.0 / u.float_shares) ELSE 0 END AS xl_float_pct
           FROM klse_universe u
           JOIN klse_l2_agg l ON u.symbol = l.symbol
           WHERE l.is_pure_buy = 1 AND u.price >= 0.20 AND l.smart_net_rm >= 200000
           ORDER BY xl_float_pct DESC, l.smart_net_rm DESC
           LIMIT 5"""
    )
    for r in top_rows:
        alerts.append({
            "trade_date": today_myt,
            "symbol": r["symbol"],
            "alert_type": "MARKET_PURE_BUY_TOP",
            "severity": "INFO",
            "message_zh": f"🔥 全市场纯抢筹焦点 {r['symbol']} {r['stock_name']}（RM {float(r['price'] or 0):.3f}, {float(r['change_pct'] or 0):+.2f}%），净买 RM {float(r['smart_net_rm'] or 0):,.0f}。",
        })

    if conn is not None:
        conn.close()
    return alerts


def dispatch_alerts(alerts: List[Dict[str, Any]], db_path: Path = Path("data/local_d1.sqlite")) -> str:
    if not alerts:
        return "none"

    tg_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    tg_chat = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    webhook_url = os.getenv("ALERT_WEBHOOK_URL", "").strip()

    channel = "d1_only"
    text_body = "📊 **KLSE Stock Pulse 盘后异动雷达**\n" + "\n".join(a["message_zh"] for a in alerts[:12])

    if tg_token and tg_chat:
        try:
            requests.post(
                f"https://api.telegram.org/bot{tg_token}/sendMessage",
                json={"chat_id": tg_chat, "text": text_body},
                timeout=10,
            )
            channel = "telegram"
        except Exception:
            pass
    elif webhook_url:
        try:
            requests.post(webhook_url, json={"content": text_body, "text": text_body}, timeout=10)
            channel = "webhook"
        except Exception:
            pass

    now_iso = datetime.now(timezone.utc).isoformat()
    if db_path.exists():
        conn = sqlite3.connect(str(db_path))
        for a in alerts:
            conn.execute(
                """INSERT INTO alert_logs (created_at, trade_date, symbol, alert_type, severity, message_zh, delivered_channel)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (now_iso, a["trade_date"], a["symbol"], a["alert_type"], a["severity"], a["message_zh"], channel),
            )
        conn.commit()
        conn.close()

    cfg = load_config()
    if cfg.d1_configured:
        for a in alerts[:15]:
            _d1_query(
                cfg,
                """INSERT INTO alert_logs (created_at, trade_date, symbol, alert_type, severity, message_zh, delivered_channel)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                [now_iso, a["trade_date"], a["symbol"], a["alert_type"], a["severity"], a["message_zh"], channel],
            )
    return channel


def refresh_watchlist_l2(db_path: Path = Path("data/local_d1.sqlite")) -> int:
    """Lightweight intraday refresh: only fetches live L2 for watchlist symbols (zero K-line blob rewrites)."""
    from pipeline.backfill_l2_and_30m import _fetch_l2_for_stock

    cfg = load_config()
    syms: List[str] = []
    if db_path.exists():
        conn = sqlite3.connect(str(db_path))
        syms = [r[0] for r in conn.execute("SELECT symbol FROM watchlist WHERE alert_enabled=1").fetchall()]
        conn.close()
    elif cfg.d1_configured:
        res = _d1_query(cfg, "SELECT symbol FROM watchlist WHERE alert_enabled=1")
        rows = (res.get("result") or [{}])[0].get("results") or []
        syms = [r["symbol"] for r in rows]

    if not syms:
        return 0

    now_iso = datetime.now(timezone.utc).isoformat()
    updated = 0
    for sym in syms:
        l2 = _fetch_l2_for_stock(sym)
        if not l2 or not l2.get("has_l2"):
            continue
        sql = """INSERT INTO klse_l2_agg (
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
                   status=excluded.status, rows_json=excluded.rows_json, updated_at=excluded.updated_at"""
        params = [
            sym, l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
            l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
            l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["is_zero_banker"],
            l2["status"], l2["rows_json"], now_iso,
        ]
        if db_path.exists():
            conn = sqlite3.connect(str(db_path))
            conn.execute(sql, params)
            conn.commit()
            conn.close()
        if cfg.d1_configured:
            _d1_query(cfg, sql, params)
        updated += 1
    return updated


def scan_universe_l2(
    db_path: Path = Path("data/local_d1.sqlite"),
    *,
    workers: int = 24,
    limit: int = 0,
) -> int:
    """Intraday full-market L2 scan (~25s): only writes active/anomalous rows to klse_l2_agg to save D1 quota."""
    from concurrent.futures import ThreadPoolExecutor, as_completed
    from pipeline.backfill_l2_and_30m import _fetch_l2_for_stock

    cfg = load_config()
    syms: List[Dict[str, Any]] = []
    if db_path.exists():
        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
        syms = [
            dict(r)
            for r in conn.execute(
                "SELECT symbol, price FROM klse_universe WHERE price > 0 ORDER BY COALESCE(mcap_m, 0) DESC"
            ).fetchall()
        ]
        conn.close()
    elif cfg.d1_configured:
        offset = 0
        while True:
            res = _d1_query(
                cfg,
                f"SELECT symbol, price FROM klse_universe WHERE price > 0 ORDER BY COALESCE(mcap_m, 0) DESC LIMIT 500 OFFSET {offset}",
            )
            batch = (res.get("result") or [{}])[0].get("results") or []
            if not batch:
                break
            syms.extend(batch)
            if len(batch) < 500:
                break
            offset += 500

    if limit > 0:
        syms = syms[:limit]
    if not syms:
        return 0

    now_iso = datetime.now(timezone.utc).isoformat()
    anomalous_rows: List[List[Any]] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futs = {pool.submit(_fetch_l2_for_stock, s["symbol"], float(s.get("price") or 0)): s["symbol"] for s in syms}
        for fut in as_completed(futs):
            sym = futs[fut]
            l2 = fut.result()
            if not l2 or not l2.get("has_l2"):
                continue
            # Only persist unusual / active L2 rows intraday (~200-350 rows) to stay well within D1 free writes
            if (
                l2.get("is_pure_buy")
                or l2.get("is_dump_trap")
                or l2.get("is_wash_trading")
                or abs(float(l2.get("smart_net_rm") or 0)) >= 50000
            ):
                anomalous_rows.append([
                    sym, l2["smart_buy_shares"], l2["smart_sell_shares"], l2["smart_net_rm"],
                    l2["active_buy_ratio"], l2["buy_count_xl"], l2["sell_count_xl"], l2["churn"],
                    l2["is_dump_trap"], l2["is_wash_trading"], l2["is_pure_buy"], l2["is_zero_banker"],
                    l2["status"], l2["rows_json"], now_iso,
                ])

    sql = """INSERT INTO klse_l2_agg (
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
               status=excluded.status, rows_json=excluded.rows_json, updated_at=excluded.updated_at"""

    if db_path.exists() and anomalous_rows:
        conn = sqlite3.connect(str(db_path))
        conn.executemany(sql, anomalous_rows)
        conn.commit()
        conn.close()

    if cfg.d1_configured and anomalous_rows:
        from pipeline.incremental_daily import _d1_batch_exec
        _d1_batch_exec(cfg, [(sql, r) for r in anomalous_rows])

    return len(anomalous_rows)


def main() -> None:
    import argparse
    parser = argparse.ArgumentParser(description="Evaluate and dispatch KLSE alerts")
    parser.add_argument("--refresh-watchlist", action="store_true", help="Refresh live L2 for watchlist before alerting")
    parser.add_argument("--scan-universe", action="store_true", help="Scan all KLSE stocks intraday for L2 anomalies")
    parser.add_argument("--workers", type=int, default=24, help="Concurrent worker threads for --scan-universe")
    args = parser.parse_args()

    refreshed = 0
    if args.scan_universe:
        refreshed = scan_universe_l2(workers=args.workers)
    elif args.refresh_watchlist:
        refreshed = refresh_watchlist_l2()

    alerts = evaluate_alerts()
    channel = dispatch_alerts(alerts)
    print(json.dumps({
        "refreshed_l2_anomalies": refreshed,
        "alert_count": len(alerts),
        "channel": channel,
        "alerts": alerts[:5],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
