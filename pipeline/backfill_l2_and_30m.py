"""Batch backfill TradeWizard L2 Smart Money + 30-minute KLSE candlesticks into SQLite & Cloudflare D1."""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import gzip
import json
import math
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests

from pipeline.config import PipelineConfig, ROOT_DIR, load_config
from pipeline.fetch_and_clean import KLSE_MOBILE_UA, _clean_num
from pipeline.storage import _d1_query, _load_schema_statements

TW_HEADERS = {
    "Origin": "https://www.thetradewizard.com",
    "Referer": "https://www.thetradewizard.com/",
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
}

_THREAD_LOCAL = threading.local()


def _get_session() -> requests.Session:
    sess = getattr(_THREAD_LOCAL, "sess", None)
    if sess is None:
        sess = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=16)
        sess.mount("https://", adapter)
        _THREAD_LOCAL.sess = sess
    return sess


def _sf(v: Any) -> float:
    try:
        f = float(v)
        return f if math.isfinite(f) else 0.0
    except (TypeError, ValueError):
        return 0.0


def _fetch_l2_for_stock(code: str, price_hint: float = 0.0) -> Dict[str, Any]:
    sess = _get_session()
    url = "https://s1.thetradewizard.com/v1/ticker.trades.agg?input=" + quote(
        json.dumps({"ticker": code})
    )
    rows: List[Dict[str, Any]] = []
    try:
        resp = sess.get(url, headers=TW_HEADERS, timeout=7.0)
        if resp.ok:
            rows = (resp.json().get("result") or {}).get("data") or []
    except Exception:
        rows = []

    valid_rows = []
    smart_buy_shares = 0.0
    smart_sell_shares = 0.0
    smart_buy_rm = 0.0
    smart_sell_rm = 0.0
    total_buy_vol = 0.0
    total_vol = 0.0
    buy_count_xl = 0
    sell_count_xl = 0

    for x in rows:
        px = _sf(x.get("price"))
        if px <= 0:
            continue
        b_xl = _sf(x.get("buyXL")) + _sf(x.get("buyXXL"))
        s_xl = _sf(x.get("sellXL")) + _sf(x.get("sellXXL"))
        b_tot = _sf(x.get("buyCumulativeVol")) if x.get("buyCumulativeVol") is not None else _sf(x.get("buy"))
        c_tot = _sf(x.get("cumulativeVol")) if x.get("cumulativeVol") is not None else (b_tot + _sf(x.get("sell")))
        smart_buy_shares += b_xl
        smart_sell_shares += s_xl
        smart_buy_rm += b_xl * px
        smart_sell_rm += s_xl * px
        total_buy_vol += b_tot
        total_vol += c_tot
        buy_count_xl += int(_sf(x.get("buyCountXL")) + _sf(x.get("buyCountXXL")))
        sell_count_xl += int(_sf(x.get("sellCountXL")) + _sf(x.get("sellCountXXL")))
        valid_rows.append({
            "price": round(px, 4),
            "totalVol": int(round(c_tot)),
            "buyVol": int(round(b_tot)),
            "sellVol": int(round(max(0.0, c_tot - b_tot))),
            "buyXL": int(round(_sf(x.get("buyXL")))),
            "buyXXL": int(round(_sf(x.get("buyXXL")))),
            "sellXL": int(round(_sf(x.get("sellXL")))),
            "sellXXL": int(round(_sf(x.get("sellXXL")))),
            "netSmartShares": int(round(b_xl - s_xl)),
        })

    if not valid_rows:
        return {
            "symbol": code,
            "has_l2": 0,
            "smart_buy_shares": 0.0,
            "smart_sell_shares": 0.0,
            "smart_net_rm": 0.0,
            "active_buy_ratio": 50.0,
            "buy_count_xl": 0,
            "sell_count_xl": 0,
            "churn": 0.0,
            "is_dump_trap": 0,
            "is_wash_trading": 0,
            "is_pure_buy": 0,
            "is_zero_banker": 1,
            "status": "未知/無L2數據",
            "rows_json": "[]",
        }

    valid_rows.sort(key=lambda r: r["price"], reverse=True)
    ref_px = price_hint if price_hint > 0 else valid_rows[0]["price"]
    smart_net_rm = smart_buy_rm - smart_sell_rm
    active_buy_ratio = round((total_buy_vol / total_vol) * 100.0, 1) if total_vol > 0 else 50.0
    total_smart = smart_buy_shares + smart_sell_shares
    churn = min(smart_buy_shares, smart_sell_shares) / total_smart if total_smart > 0 else 0.0

    is_dump_trap = 0
    is_wash_trading = 0
    is_pure_buy = 0
    is_zero_banker = 0
    status = "未知/無L2數據"

    if smart_net_rm < -200000:
        is_dump_trap = 1
        status = f"🚨 惡性出貨 (淨砸 RM {abs(smart_net_rm) / 10000:.1f}萬)"
    elif smart_buy_shares == 0 and smart_sell_shares == 0:
        is_zero_banker = 1
        status = "💤 零主力 (純散戶自嗨)"
    elif smart_buy_shares > 0 and smart_sell_shares == 0:
        is_pure_buy = 1
        status = f"💎 零大拋單淨搶籌 (+RM {smart_net_rm / 10000:.1f}萬)"
    elif churn >= 0.40 and abs(smart_net_rm) < total_smart * ref_px * 0.15:
        is_wash_trading = 1
        status = f"⚠️ 左手倒右手嫌疑 (對倒率 {churn * 100:.0f}%)"
    elif smart_net_rm > 0:
        status = f"✅ 主力真金流入 (+RM {smart_net_rm / 10000:.1f}萬)"
    else:
        status = f"🔻 主力微弱流出 (-RM {abs(smart_net_rm) / 10000:.1f}萬)"

    return {
        "symbol": code,
        "has_l2": 1,
        "smart_buy_shares": round(smart_buy_shares),
        "smart_sell_shares": round(smart_sell_shares),
        "smart_net_rm": round(smart_net_rm),
        "active_buy_ratio": active_buy_ratio,
        "buy_count_xl": buy_count_xl,
        "sell_count_xl": sell_count_xl,
        "churn": round(churn, 3),
        "is_dump_trap": is_dump_trap,
        "is_wash_trading": is_wash_trading,
        "is_pure_buy": is_pure_buy,
        "is_zero_banker": is_zero_banker,
        "status": status,
        "rows_json": json.dumps(valid_rows[:24], separators=(",", ":")),
    }


def _parse_30m_json(data: Any, myt_tz: timezone) -> List[List[Any]]:
    if not isinstance(data, dict) or data.get("s") != "ok" or not data.get("t"):
        return []
    ts_list = data["t"]
    opens, highs, lows, closes, vols = (
        data.get("o") or [],
        data.get("h") or [],
        data.get("l") or [],
        data.get("c") or [],
        data.get("v") or [],
    )
    seen = set()
    bars: List[Tuple[float, List[Any]]] = []
    for i, sec in enumerate(ts_list):
        try:
            sec_f = float(sec)
            if sec_f in seen:
                continue
            c_val = float(closes[i])
            if not (c_val > 0 and math.isfinite(c_val)):
                continue
            seen.add(sec_f)
            dt_myt = datetime.fromtimestamp(sec_f, tz=timezone.utc).astimezone(myt_tz)
            t_str = dt_myt.strftime("%Y-%m-%d %H:%M")
            o_val = float(opens[i]) if i < len(opens) and opens[i] is not None else c_val
            h_val = float(highs[i]) if i < len(highs) and highs[i] is not None else c_val
            l_val = float(lows[i]) if i < len(lows) and lows[i] is not None else c_val
            v_val = float(vols[i]) if i < len(vols) and vols[i] is not None else 0.0
            h_clean = max(o_val, c_val, h_val)
            l_clean = min(o_val, c_val, l_val) if l_val > 0 else min(o_val, c_val)
            bars.append((
                sec_f,
                [
                    t_str,
                    _clean_num(o_val, 4),
                    _clean_num(h_clean, 4),
                    _clean_num(l_clean, 4),
                    _clean_num(c_val, 4),
                    max(0, int(round(v_val))),
                ],
            ))
        except Exception:
            continue
    bars.sort(key=lambda x: x[0])
    return [b[1] for b in bars]


def _fetch_30m_for_stock(code: str, short_name: str, countback: int = 6000) -> Optional[Dict[str, Any]]:
    sess = _get_session()
    myt_tz = timezone(timedelta(hours=8))
    now_sec = int(time.time())
    from_sec = now_sec - 760 * 86400
    to_sec = now_sec + 86400

    # 1. Primary: TradeWizard 30m (supports up to 6,000 bars = ~2 years, zero burst rate limit)
    bars: List[List[Any]] = []
    source = "tradewizard_30m"
    if short_name:
        tw_url = (
            f"https://s1.thetradewizard.com/api/v1/tvCharts/history"
            f"?symbol={quote(short_name)}&resolution=30&countback={countback}&currencyCode=MYR&from={from_sec}&to={to_sec}"
        )
        try:
            r = sess.get(tw_url, headers=TW_HEADERS, timeout=8.0)
            if r.ok:
                bars = _parse_30m_json(r.json(), myt_tz)
        except Exception:
            bars = []

    # 2. Fallback: KLSE Screener UDF 30m if TradeWizard had no rows
    if not bars:
        udf_url = (
            f"https://mobapp.klsescreener.com/v2/trading_view/history"
            f"?symbol={code}&resolution=30&from={now_sec - 210 * 86400}&to={to_sec}&countback=2000"
        )
        try:
            r2 = sess.get(
                udf_url,
                headers={"User-Agent": KLSE_MOBILE_UA, "Referer": f"https://mobapp.klsescreener.com/v2/charting/chart/{code}"},
                timeout=6.0,
            )
            if r2.status_code == 200 and r2.content:
                bars = _parse_30m_json(r2.json(), myt_tz)
                if bars:
                    source = "klsescreener_udf_30m"
        except Exception:
            bars = []

    if not bars:
        return None

    raw_json = json.dumps(bars, separators=(",", ":")).encode("utf-8")
    gz_b64 = base64.b64encode(gzip.compress(raw_json, compresslevel=6)).decode("ascii")
    return {
        "symbol": code,
        "source": source,
        "earliest_time": bars[0][0],
        "latest_time": bars[-1][0],
        "bars_count": len(bars),
        "ohlcv_gz_b64": gz_b64,
        "raw_bytes": len(raw_json),
        "gz_bytes": len(gz_b64),
    }


def _save_local(
    l2_rows: List[Dict[str, Any]],
    k30_rows: List[Dict[str, Any]],
    updated_at: str,
) -> Tuple[int, int]:
    db_path = ROOT_DIR / "data" / "local_d1.sqlite"
    conn = sqlite3.connect(db_path)
    l2_cnt = 0
    k30_cnt = 0
    try:
        for stmt in _load_schema_statements():
            conn.execute(stmt)
        for r in l2_rows:
            conn.execute(
                """
                INSERT INTO klse_l2_agg (
                  symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm,
                  active_buy_ratio, buy_count_xl, sell_count_xl, churn,
                  is_dump_trap, is_wash_trading, is_pure_buy, is_zero_banker,
                  status, rows_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                  has_l2=excluded.has_l2, smart_buy_shares=excluded.smart_buy_shares,
                  smart_sell_shares=excluded.smart_sell_shares, smart_net_rm=excluded.smart_net_rm,
                  active_buy_ratio=excluded.active_buy_ratio, buy_count_xl=excluded.buy_count_xl,
                  sell_count_xl=excluded.sell_count_xl, churn=excluded.churn,
                  is_dump_trap=excluded.is_dump_trap, is_wash_trading=excluded.is_wash_trading,
                  is_pure_buy=excluded.is_pure_buy, is_zero_banker=excluded.is_zero_banker,
                  status=excluded.status, rows_json=excluded.rows_json, updated_at=excluded.updated_at
                """,
                (
                    r["symbol"], r["has_l2"], r["smart_buy_shares"], r["smart_sell_shares"], r["smart_net_rm"],
                    r["active_buy_ratio"], r["buy_count_xl"], r["sell_count_xl"], r["churn"],
                    r["is_dump_trap"], r["is_wash_trading"], r["is_pure_buy"], r["is_zero_banker"],
                    r["status"], r["rows_json"], updated_at,
                ),
            )
            l2_cnt += 1

        for k in k30_rows:
            conn.execute(
                """
                INSERT INTO klse_history_30m (
                  symbol, source, earliest_time, latest_time, bars_count, ohlcv_gz_b64, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                  source=excluded.source, earliest_time=excluded.earliest_time,
                  latest_time=excluded.latest_time, bars_count=excluded.bars_count,
                  ohlcv_gz_b64=excluded.ohlcv_gz_b64, updated_at=excluded.updated_at
                """,
                (
                    k["symbol"], k["source"], k["earliest_time"], k["latest_time"],
                    k["bars_count"], k["ohlcv_gz_b64"], updated_at,
                ),
            )
            k30_cnt += 1

        conn.commit()
    finally:
        conn.close()
    return l2_cnt, k30_cnt


def _upload_d1(
    cfg: PipelineConfig,
    l2_rows: List[Dict[str, Any]],
    k30_rows: List[Dict[str, Any]],
    updated_at: str,
) -> Dict[str, Any]:
    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{cfg.cf_account_id}"
        f"/d1/database/{cfg.cf_d1_database_id}/query"
    )
    headers = {
        "Authorization": f"Bearer {cfg.cf_api_token}",
        "Content-Type": "application/json",
    }
    d1_tl = threading.local()

    def post_d1(sql: str, params: List[Any]) -> Dict[str, Any]:
        sess = getattr(d1_tl, "sess", None)
        if sess is None:
            sess = requests.Session()
            sess.headers.update(headers)
            d1_tl.sess = sess
        for attempt in range(3):
            resp = sess.post(url, json={"sql": sql, "params": params}, timeout=45)
            if resp.status_code == 429 or resp.status_code >= 500:
                time.sleep(1.0 + attempt)
                continue
            resp.raise_for_status()
            data = resp.json()
            if not data.get("success"):
                raise RuntimeError(f"D1 error: {data.get('errors')}")
            return data
        raise RuntimeError("D1 request failed after retries")

    last_size = None

    # 1. Batch L2 (5 rows * 16 params = 80 params <= 100)
    l2_written = 0
    if l2_rows:
        l2_ph = "(" + ",".join(["?"] * 16) + ")"
        l2_prefix = (
            "INSERT INTO klse_l2_agg ("
            "symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm, "
            "active_buy_ratio, buy_count_xl, sell_count_xl, churn, "
            "is_dump_trap, is_wash_trading, is_pure_buy, is_zero_banker, "
            "status, rows_json, updated_at"
            ") VALUES "
        )
        l2_conflict = (
            " ON CONFLICT(symbol) DO UPDATE SET "
            "has_l2=excluded.has_l2, smart_buy_shares=excluded.smart_buy_shares, "
            "smart_sell_shares=excluded.smart_sell_shares, smart_net_rm=excluded.smart_net_rm, "
            "active_buy_ratio=excluded.active_buy_ratio, buy_count_xl=excluded.buy_count_xl, "
            "sell_count_xl=excluded.sell_count_xl, churn=excluded.churn, "
            "is_dump_trap=excluded.is_dump_trap, is_wash_trading=excluded.is_wash_trading, "
            "is_pure_buy=excluded.is_pure_buy, is_zero_banker=excluded.is_zero_banker, "
            "status=excluded.status, rows_json=excluded.rows_json, updated_at=excluded.updated_at"
        )
        l2_chunks = [l2_rows[i : i + 5] for i in range(0, len(l2_rows), 5)]

        def up_l2(ch: List[Dict[str, Any]]) -> Tuple[int, Optional[int]]:
            sql = l2_prefix + ",".join([l2_ph] * len(ch)) + l2_conflict
            params: List[Any] = []
            for r in ch:
                params.extend([
                    r["symbol"], r["has_l2"], r["smart_buy_shares"], r["smart_sell_shares"], r["smart_net_rm"],
                    r["active_buy_ratio"], r["buy_count_xl"], r["sell_count_xl"], r["churn"],
                    r["is_dump_trap"], r["is_wash_trading"], r["is_pure_buy"], r["is_zero_banker"],
                    r["status"], r["rows_json"], updated_at,
                ])
            res = post_d1(sql, params)
            meta = (res.get("result") or [{}])[0].get("meta") or {}
            return len(ch), meta.get("size_after")

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for cnt, sz in pool.map(up_l2, l2_chunks):
                l2_written += cnt
                if sz:
                    last_size = sz

    # 2. Batch 30m candlesticks (4 rows * 7 params = 28 params)
    k30_written = 0
    if k30_rows:
        k30_ph = "(" + ",".join(["?"] * 7) + ")"
        k30_prefix = (
            "INSERT INTO klse_history_30m ("
            "symbol, source, earliest_time, latest_time, bars_count, ohlcv_gz_b64, updated_at"
            ") VALUES "
        )
        k30_conflict = (
            " ON CONFLICT(symbol) DO UPDATE SET "
            "source=excluded.source, earliest_time=excluded.earliest_time, "
            "latest_time=excluded.latest_time, bars_count=excluded.bars_count, "
            "ohlcv_gz_b64=excluded.ohlcv_gz_b64, updated_at=excluded.updated_at"
        )
        k30_chunks = [k30_rows[i : i + 4] for i in range(0, len(k30_rows), 4)]

        def up_k30(ch: List[Dict[str, Any]]) -> Tuple[int, Optional[int]]:
            sql = k30_prefix + ",".join([k30_ph] * len(ch)) + k30_conflict
            params: List[Any] = []
            for k in ch:
                params.extend([
                    k["symbol"], k["source"], k["earliest_time"], k["latest_time"],
                    k["bars_count"], k["ohlcv_gz_b64"], updated_at,
                ])
            res = post_d1(sql, params)
            meta = (res.get("result") or [{}])[0].get("meta") or {}
            return len(ch), meta.get("size_after")

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for cnt, sz in pool.map(up_k30, k30_chunks):
                k30_written += cnt
                if sz:
                    last_size = sz

    return {"d1_l2_rows": l2_written, "d1_30m_rows": k30_written, "d1_size_after_bytes": last_size}


def main() -> None:
    parser = argparse.ArgumentParser(description="Backfill KLSE L2 Smart Money + 30m K-lines to SQLite & D1")
    parser.add_argument("--countback", type=int, default=6000, help="30m bars countback (default 6000 ~ 2 years)")
    parser.add_argument("--limit", type=int, default=0, help="Max pending stocks to process this run")
    parser.add_argument("--offset", type=int, default=0, help="Row offset into universe")
    args = parser.parse_args()

    cfg = load_config()
    db_path = ROOT_DIR / "data" / "local_d1.sqlite"
    conn = sqlite3.connect(db_path)
    for stmt in _load_schema_statements():
        conn.execute(stmt)
    conn.commit()
    conn.row_factory = sqlite3.Row

    # Skip stocks already having BOTH L2 and 30m ingested unless offset=0 & we want resume-safe
    done_syms = {
        r[0]
        for r in conn.execute(
            "SELECT a.symbol FROM klse_l2_agg a INNER JOIN klse_history_30m b ON a.symbol = b.symbol"
        ).fetchall()
    }
    all_items = [
        dict(r)
        for r in conn.execute(
            "SELECT symbol, stock_name, price FROM klse_universe ORDER BY symbol ASC"
        ).fetchall()
    ]
    conn.close()

    if cfg.d1_configured:
        for stmt in _load_schema_statements():
            _d1_query(cfg, stmt)

    pending_items = [it for it in all_items if it["symbol"] not in done_syms]
    if args.offset > 0:
        pending_items = pending_items[args.offset :]
    if args.limit > 0:
        pending_items = pending_items[: args.limit]

    print(
        f"KLSE L2 + 30m backfill: {len(pending_items)} pending (already done={len(done_syms)}/{len(all_items)})",
        flush=True,
    )

    def fetch_both(it: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
        code = it["symbol"]
        short = it["stock_name"] or code
        px = float(it["price"] or 0.0)
        l2 = _fetch_l2_for_stock(code, px)
        k30 = _fetch_30m_for_stock(code, short, countback=args.countback)
        return l2, k30

    t0 = time.time()
    buf_l2: List[Dict[str, Any]] = []
    buf_k30: List[Dict[str, Any]] = []
    processed = 0
    total_l2 = 0
    total_k30 = 0
    last_d1_size = None

    def flush() -> None:
        nonlocal total_l2, total_k30, last_d1_size
        if not buf_l2 and not buf_k30:
            return
        ts_now = datetime.now(timezone.utc).isoformat()
        lc_l2, lc_k30 = _save_local(buf_l2, buf_k30, ts_now)
        total_l2 += lc_l2
        total_k30 += lc_k30
        if cfg.d1_configured:
            rep = _upload_d1(cfg, buf_l2, buf_k30, ts_now)
            if rep.get("d1_size_after_bytes"):
                last_d1_size = rep["d1_size_after_bytes"]
        buf_l2.clear()
        buf_k30.clear()

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        futs = [pool.submit(fetch_both, it) for it in pending_items]
        for fut in concurrent.futures.as_completed(futs):
            l2, k30 = fut.result()
            buf_l2.append(l2)
            if k30 is not None:
                buf_k30.append(k30)
            processed += 1
            if processed % 150 == 0 or processed == len(pending_items):
                flush()
                print(
                    f"  Progress: {processed}/{len(pending_items)} | flushed L2={total_l2}, 30m={total_k30} | D1_MB={round((last_d1_size or 0)/(1024*1024), 2)} ({time.time()-t0:.1f}s)",
                    flush=True,
                )

    conn = sqlite3.connect(db_path)
    l2_stats = conn.execute(
        "SELECT COUNT(*), SUM(has_l2), SUM(is_pure_buy), SUM(is_dump_trap), SUM(is_wash_trading), SUM(is_zero_banker) FROM klse_l2_agg"
    ).fetchone()
    k30_stats = conn.execute(
        "SELECT COUNT(*), MIN(earliest_time), MAX(latest_time), ROUND(AVG(bars_count),1), SUM(bars_count) FROM klse_history_30m"
    ).fetchone()
    conn.close()
    print(json.dumps({
        "runProcessed": processed,
        "elapsedSeconds": round(time.time() - t0, 2),
        "d1SizeBytes": last_d1_size,
        "l2Summary": {
            "totalRows": l2_stats[0],
            "withL2": l2_stats[1],
            "pureBuy": l2_stats[2],
            "dumpTrap": l2_stats[3],
            "washTrading": l2_stats[4],
            "zeroBanker": l2_stats[5],
        },
        "history30mSummary": {
            "stocksCount": k30_stats[0],
            "minEarliest": k30_stats[1],
            "maxLatest": k30_stats[2],
            "avgBars": k30_stats[3],
            "totalBars": k30_stats[4],
        },
    }, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
