"""One-shot 20-year KLSE Universe backfill & comparison ingestion (local SQLite + Cloudflare D1)."""

from __future__ import annotations

import base64
import concurrent.futures
import gzip
import json
import re
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd
import requests
import yfinance as yf
from bs4 import BeautifulSoup

from pipeline.config import PipelineConfig, ROOT_DIR, load_config
from pipeline.fetch_and_clean import (
    KLSE_MOBILE_UA,
    _clean_num,
    _fetch_klse_session_cookies,
    clean_ohlcv_dataframe,
    compute_indicators,
)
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


def _get_thread_session() -> requests.Session:
    sess = getattr(_THREAD_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=16)
        sess.mount("https://", adapter)
        _THREAD_LOCAL.session = sess
    return sess


def _parse_float(raw: str) -> Optional[float]:
    txt = str(raw or "").strip().replace(",", "").replace("%", "")
    if not txt or txt in ("-", "--", "N/A", "null"):
        return None
    try:
        val = float(txt)
        return val
    except ValueError:
        return None


def _parse_market_from_category(cat: str) -> Tuple[str, str]:
    txt = str(cat or "").strip()
    market = "MAIN"
    sector = txt
    if "," in txt:
        parts = [p.strip() for p in txt.rsplit(",", 1)]
        sector = parts[0]
        mkt_raw = parts[1].upper()
        if "ACE" in mkt_raw:
            market = "ACE"
        elif "LEAP" in mkt_raw:
            market = "LEAP"
        elif "ETF" in mkt_raw:
            market = "ETF"
        elif "MAIN" in mkt_raw:
            market = "MAIN"
        else:
            market = mkt_raw[:16]
    return market, sector


def fetch_klse_universe_catalog() -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Merge klsescreener.com/v2/screener/quote_results (1,171+ stocks) with TradeWizard profile/full."""
    resp_qr = requests.get(
        "https://www.klsescreener.com/v2/screener/quote_results",
        headers={"User-Agent": TW_HEADERS["User-Agent"]},
        timeout=20,
    )
    resp_qr.raise_for_status()
    soup = BeautifulSoup(resp_qr.text, "html.parser")

    tw_catalog: Dict[str, Dict[str, Any]] = {}
    try:
        r_tw = requests.get(
            "https://s1.thetradewizard.com/api/v1/tickers/profile/full",
            headers=TW_HEADERS,
            timeout=15,
        )
        if r_tw.ok:
            for it in r_tw.json().get("data") or []:
                t = str(it.get("ticker") or "").strip().upper()
                if t:
                    tw_catalog[t] = it
    except Exception:
        pass

    universe: Dict[str, Dict[str, Any]] = {}
    for tr in soup.select("table tbody tr"):
        tds = [td.get_text(" ", strip=True) for td in tr.select("td")]
        if len(tds) < 16:
            continue
        raw_name = tds[0]
        code = tds[1].strip().upper()
        if not code or not re.match(r"^[A-Z0-9]{1,12}$", code):
            continue

        syariah = 1 if "[s]" in raw_name.lower() else 0
        short_name = re.sub(r"\s*\[s\]\s*", "", raw_name, flags=re.IGNORECASE).strip()
        market, sector = _parse_market_from_category(tds[2])
        vol_lots = _parse_float(tds[7])
        vol_shares = int(vol_lots * 100) if vol_lots is not None else 0

        tw_meta = tw_catalog.get(code) or {}
        if tw_meta.get("shariah") is True:
            syariah = 1
        if tw_meta.get("market"):
            market = str(tw_meta["market"]).upper()

        universe[code] = {
            "symbol": code,
            "stock_name": str(tw_meta.get("shortName") or short_name).upper(),
            "company_name": str(tw_meta.get("properName") or short_name),
            "market": market,
            "sector": sector,
            "syariah": syariah,
            "price": _parse_float(tds[3]),
            "change_pct": _parse_float(tds[5]),
            "week_52": tds[6] or None,
            "volume": vol_shares,
            "eps": _parse_float(tds[8]),
            "dps": _parse_float(tds[9]),
            "nta": _parse_float(tds[10]),
            "pe": _parse_float(tds[11]),
            "dy": _parse_float(tds[12]),
            "roe": _parse_float(tds[13]),
            "ptbv": _parse_float(tds[14]),
            "mcap_m": _parse_float(tds[15]),
        }

    # Include any extra MAIN/ACE/LEAP/ETF tickers present in TradeWizard catalog
    extra_added = 0
    for code, it in tw_catalog.items():
        mkt = str(it.get("market") or "").upper()
        if mkt not in ("MAIN", "ACE", "LEAP", "ETF"):
            continue
        if code in universe:
            continue
        extra_added += 1
        universe[code] = {
            "symbol": code,
            "stock_name": str(it.get("shortName") or code).upper(),
            "company_name": str(it.get("properName") or it.get("shortName") or code),
            "market": mkt,
            "sector": str(it.get("sectorCode") or mkt),
            "syariah": 1 if it.get("shariah") else 0,
            "price": None,
            "change_pct": None,
            "week_52": None,
            "volume": 0,
            "eps": None,
            "dps": None,
            "nta": None,
            "pe": None,
            "dy": None,
            "roe": None,
            "ptbv": None,
            "mcap_m": None,
        }

    stats = {
        "quote_results_rows": len(universe) - extra_added,
        "tw_catalog_total": len(tw_catalog),
        "extra_tw_equities_added": extra_added,
        "merged_universe_total": len(universe),
    }
    return list(universe.values()), stats


def _bars_json_to_df(data: Any, myt_tz: timezone) -> pd.DataFrame:
    if not isinstance(data, dict) or data.get("s") != "ok" or not data.get("t"):
        return pd.DataFrame()
    ts_list = data["t"]
    opens, highs, lows, closes, vols = (
        data.get("o") or [],
        data.get("h") or [],
        data.get("l") or [],
        data.get("c") or [],
        data.get("v") or [],
    )
    dates, rows = [], []
    for i, sec in enumerate(ts_list):
        try:
            c_val = float(closes[i])
            if c_val <= 0:
                continue
            dt_myt = datetime.fromtimestamp(float(sec), tz=timezone.utc).astimezone(myt_tz)
            o_val = float(opens[i]) if i < len(opens) and opens[i] is not None else c_val
            h_val = float(highs[i]) if i < len(highs) and highs[i] is not None else c_val
            l_val = float(lows[i]) if i < len(lows) and lows[i] is not None else c_val
            v_val = float(vols[i]) if i < len(vols) and vols[i] is not None else 0.0
            dates.append(pd.Timestamp(dt_myt.strftime("%Y-%m-%d")))
            rows.append({
                "Open": o_val,
                "High": max(o_val, c_val, h_val),
                "Low": min(o_val, c_val, l_val) if l_val > 0 else min(o_val, c_val),
                "Close": c_val,
                "Volume": max(0.0, v_val),
            })
        except Exception:
            continue
    return pd.DataFrame(rows, index=pd.DatetimeIndex(dates)) if rows else pd.DataFrame()


def _fetch_20y_history_for_item(
    item: Dict[str, Any],
    years: int = 22,
    udf_only: bool = False,
) -> Dict[str, Any]:
    """Fetch up to 22Y daily OHLCV (KLSE UDF primary with 202 retry, TradeWizard OHLC fallback)."""
    code = item["symbol"]
    short_name = item["stock_name"]
    now_sec = int(time.time())
    from_sec = now_sec - years * 365 * 86400
    to_sec = now_sec + 86400
    myt_tz = timezone(timedelta(hours=8))
    sess = _get_thread_session()

    source = "klsescreener_udf"
    raw_df = pd.DataFrame()

    # 1. Primary: KLSE Screener UDF (up to 6,001 bars -> 2002..2026) with 202/429 backoff
    udf_url = (
        f"https://mobapp.klsescreener.com/v2/trading_view/history"
        f"?symbol={code}&resolution=D&from={from_sec}&to={to_sec}&countback=6000"
    )
    headers = {
        "User-Agent": KLSE_MOBILE_UA,
        "Accept": "application/json, text/plain, */*",
        "Referer": f"https://mobapp.klsescreener.com/v2/charting/chart/{code}",
    }
    for attempt in range(3):
        try:
            time.sleep(0.18 if attempt == 0 else 1.5 * attempt)
            resp = sess.get(udf_url, headers=headers, timeout=6.5)
            if resp.status_code in (202, 429, 502, 503):
                continue
            data = resp.json() if resp.content else {}
            if resp.status_code in (401, 403):
                ck_sess = _fetch_klse_session_cookies(code)
                if ck_sess is not None:
                    resp = ck_sess.get(udf_url, headers=headers, timeout=6.5)
                    data = resp.json() if resp.content else {}
            raw_df = _bars_json_to_df(data, myt_tz)
            break
        except Exception:
            raw_df = pd.DataFrame()

    # 2. Fallback: TradeWizard tvCharts/history (~2015..2026) if UDF had no rows
    if raw_df.empty and not udf_only and short_name:
        try:
            tw_url = (
                f"https://s1.thetradewizard.com/api/v1/tvCharts/history"
                f"?symbol={short_name}&resolution=1D&countback=6000&currencyCode=MYR&from={from_sec}&to={to_sec}"
            )
            r_tw = sess.get(tw_url, headers=TW_HEADERS, timeout=5.5)
            if r_tw.ok:
                j2 = r_tw.json()
                raw_df = _bars_json_to_df(j2, myt_tz)
                if not raw_df.empty:
                    source = "tradewizard_ohlcv"
        except Exception:
            pass

    if raw_df.empty:
        return {
            "meta": {
                **item,
                "rsi14": None,
                "sma20": None,
                "sma50": None,
                "trend": None,
                "bars_count": 0,
                "earliest_date": None,
                "latest_date": None,
                "data_source": "none",
            },
            "history": None,
            "raw_bytes": 0,
            "gz_bytes": 0,
        }

    clean_df, _ = clean_ohlcv_dataframe(raw_df)
    if clean_df.empty:
        return {
            "meta": {
                **item,
                "rsi14": None,
                "sma20": None,
                "sma50": None,
                "trend": None,
                "bars_count": 0,
                "earliest_date": None,
                "latest_date": None,
                "data_source": "none",
            },
            "history": None,
            "raw_bytes": 0,
            "gz_bytes": 0,
        }

    enriched = compute_indicators(clean_df)
    last_row = enriched.iloc[-1]
    close_now = _clean_num(last_row["close"], 4)
    sma20 = _clean_num(last_row.get("sma20"), 4)
    sma50 = _clean_num(last_row.get("sma50"), 4)
    rsi14 = _clean_num(last_row.get("rsi14"), 2)
    trend = (
        "UPTREND"
        if (close_now and sma20 and sma50 and close_now > sma20 > sma50)
        else (
            "DOWNTREND"
            if (close_now and sma20 and sma50 and close_now < sma20 < sma50)
            else "CONSOLIDATION"
        )
    )

    compact_bars = [
        [
            ts.strftime("%Y-%m-%d"),
            _clean_num(r["open"], 4),
            _clean_num(r["high"], 4),
            _clean_num(r["low"], 4),
            _clean_num(r["close"], 4),
            int(r["volume"]),
        ]
        for ts, r in enriched.iterrows()
    ]
    earliest_date = compact_bars[0][0]
    latest_date = compact_bars[-1][0]

    raw_json = json.dumps(compact_bars, separators=(",", ":")).encode("utf-8")
    gz_b64 = base64.b64encode(gzip.compress(raw_json, compresslevel=6)).decode("ascii")

    updated_price = item["price"] if item["price"] is not None else close_now
    updated_vol = item["volume"] if (item["volume"] and item["volume"] > 0) else compact_bars[-1][5]

    return {
        "meta": {
            **item,
            "price": updated_price,
            "volume": updated_vol,
            "rsi14": rsi14,
            "sma20": sma20,
            "sma50": sma50,
            "trend": trend,
            "bars_count": len(compact_bars),
            "earliest_date": earliest_date,
            "latest_date": latest_date,
            "data_source": source,
        },
        "history": {
            "symbol": code,
            "source": source,
            "earliest_date": earliest_date,
            "latest_date": latest_date,
            "bars_count": len(compact_bars),
            "ohlcv_gz_b64": gz_b64,
        },
        "raw_bytes": len(raw_json),
        "gz_bytes": len(gz_b64),
    }


def _save_local_sqlite(
    results: List[Dict[str, Any]],
    updated_at: str,
) -> int:
    db_path = ROOT_DIR / "data" / "local_d1.sqlite"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    rows_written = 0
    try:
        for stmt in _load_schema_statements():
            conn.execute(stmt)

        for res in results:
            m = res["meta"]
            conn.execute(
                """
                INSERT INTO klse_universe (
                  symbol, stock_name, company_name, market, sector, syariah,
                  price, change_pct, week_52, volume,
                  eps, dps, nta, pe, dy, roe, ptbv, mcap_m,
                  rsi14, sma20, sma50, trend,
                  bars_count, earliest_date, latest_date, data_source, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                  stock_name = excluded.stock_name,
                  company_name = excluded.company_name,
                  market = excluded.market,
                  sector = excluded.sector,
                  syariah = excluded.syariah,
                  price = excluded.price,
                  change_pct = excluded.change_pct,
                  week_52 = excluded.week_52,
                  volume = excluded.volume,
                  eps = excluded.eps,
                  dps = excluded.dps,
                  nta = excluded.nta,
                  pe = excluded.pe,
                  dy = excluded.dy,
                  roe = excluded.roe,
                  ptbv = excluded.ptbv,
                  mcap_m = excluded.mcap_m,
                  rsi14 = excluded.rsi14,
                  sma20 = excluded.sma20,
                  sma50 = excluded.sma50,
                  trend = excluded.trend,
                  bars_count = excluded.bars_count,
                  earliest_date = excluded.earliest_date,
                  latest_date = excluded.latest_date,
                  data_source = excluded.data_source,
                  updated_at = excluded.updated_at
                """,
                (
                    m["symbol"], m["stock_name"], m["company_name"], m["market"], m["sector"], m["syariah"],
                    m["price"], m["change_pct"], m["week_52"], m["volume"],
                    m["eps"], m["dps"], m["nta"], m["pe"], m["dy"], m["roe"], m["ptbv"], m["mcap_m"],
                    m["rsi14"], m["sma20"], m["sma50"], m["trend"],
                    m["bars_count"], m["earliest_date"], m["latest_date"], m["data_source"], updated_at,
                ),
            )
            rows_written += 1

            h = res["history"]
            if h is not None:
                conn.execute(
                    """
                    INSERT INTO klse_history_20y (
                      symbol, source, earliest_date, latest_date, bars_count, ohlcv_gz_b64, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(symbol) DO UPDATE SET
                      source = excluded.source,
                      earliest_date = excluded.earliest_date,
                      latest_date = excluded.latest_date,
                      bars_count = excluded.bars_count,
                      ohlcv_gz_b64 = excluded.ohlcv_gz_b64,
                      updated_at = excluded.updated_at
                    """,
                    (
                        h["symbol"], h["source"], h["earliest_date"], h["latest_date"],
                        h["bars_count"], h["ohlcv_gz_b64"], updated_at,
                    ),
                )
                rows_written += 1

        conn.commit()
    finally:
        conn.close()
    return rows_written


def _upload_batch_to_d1(
    cfg: PipelineConfig,
    results: List[Dict[str, Any]],
    updated_at: str,
) -> Dict[str, Any]:
    for stmt in _load_schema_statements():
        _d1_query(cfg, stmt)

    url = (
        f"https://api.cloudflare.com/client/v4/accounts/{cfg.cf_account_id}"
        f"/d1/database/{cfg.cf_d1_database_id}/query"
    )
    headers = {
        "Authorization": f"Bearer {cfg.cf_api_token}",
        "Content-Type": "application/json",
    }

    d1_local = threading.local()

    def post_d1(sql: str, params: List[Any]) -> Dict[str, Any]:
        sess = getattr(d1_local, "sess", None)
        if sess is None:
            sess = requests.Session()
            sess.headers.update(headers)
            d1_local.sess = sess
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

    # 1. Batch klse_universe inserts: 3 rows per statement (3 * 27 = 81 bound params <= 100 limit)
    univ_written = 0
    chunk_size = 3
    row_placeholders = "(" + ",".join(["?"] * 27) + ")"
    batch_sql = (
        "INSERT INTO klse_universe ("
        "symbol, stock_name, company_name, market, sector, syariah, "
        "price, change_pct, week_52, volume, eps, dps, nta, pe, dy, roe, ptbv, mcap_m, "
        "rsi14, sma20, sma50, trend, bars_count, earliest_date, latest_date, data_source, updated_at"
        ") VALUES "
    )
    on_conflict = (
        " ON CONFLICT(symbol) DO UPDATE SET "
        "stock_name=excluded.stock_name, company_name=excluded.company_name, market=excluded.market, "
        "sector=excluded.sector, syariah=excluded.syariah, price=excluded.price, change_pct=excluded.change_pct, "
        "week_52=excluded.week_52, volume=excluded.volume, eps=excluded.eps, dps=excluded.dps, nta=excluded.nta, "
        "pe=excluded.pe, dy=excluded.dy, roe=excluded.roe, ptbv=excluded.ptbv, mcap_m=excluded.mcap_m, "
        "rsi14=excluded.rsi14, sma20=excluded.sma20, sma50=excluded.sma50, trend=excluded.trend, "
        "bars_count=excluded.bars_count, earliest_date=excluded.earliest_date, latest_date=excluded.latest_date, "
        "data_source=excluded.data_source, updated_at=excluded.updated_at"
    )

    univ_chunks = [results[i : i + chunk_size] for i in range(0, len(results), chunk_size)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        def upload_univ_chunk(chunk: List[Dict[str, Any]]) -> int:
            sql = batch_sql + ",".join([row_placeholders] * len(chunk)) + on_conflict
            params: List[Any] = []
            for r in chunk:
                m = r["meta"]
                params.extend([
                    m["symbol"], m["stock_name"], m["company_name"], m["market"], m["sector"], m["syariah"],
                    m["price"], m["change_pct"], m["week_52"], m["volume"],
                    m["eps"], m["dps"], m["nta"], m["pe"], m["dy"], m["roe"], m["ptbv"], m["mcap_m"],
                    m["rsi14"], m["sma20"], m["sma50"], m["trend"],
                    m["bars_count"], m["earliest_date"], m["latest_date"], m["data_source"], updated_at,
                ])
            post_d1(sql, params)
            return len(chunk)

        for n in pool.map(upload_univ_chunk, univ_chunks):
            univ_written += n
            if univ_written % 300 < chunk_size or univ_written == len(results):
                print(f"  D1 klse_universe uploaded: {univ_written}/{len(results)}", flush=True)

    # 2. Batch compressed 20Y histories into klse_history_20y (4 rows * 7 params = 28 params per call, 4 workers)
    hist_items = [r["history"] for r in results if r["history"] is not None]
    hist_written = 0
    errors: List[str] = []
    last_db_size = None

    hist_chunk_size = 4
    hist_ph = "(" + ",".join(["?"] * 7) + ")"
    hist_prefix = (
        "INSERT INTO klse_history_20y ("
        "symbol, source, earliest_date, latest_date, bars_count, ohlcv_gz_b64, updated_at"
        ") VALUES "
    )
    hist_conflict = (
        " ON CONFLICT(symbol) DO UPDATE SET "
        "source=excluded.source, earliest_date=excluded.earliest_date, latest_date=excluded.latest_date, "
        "bars_count=excluded.bars_count, ohlcv_gz_b64=excluded.ohlcv_gz_b64, updated_at=excluded.updated_at"
    )
    hist_chunks = [hist_items[i : i + hist_chunk_size] for i in range(0, len(hist_items), hist_chunk_size)]

    def upload_hist_chunk(chunk: List[Dict[str, Any]]) -> Tuple[int, Optional[int]]:
        sql = hist_prefix + ",".join([hist_ph] * len(chunk)) + hist_conflict
        params: List[Any] = []
        for h in chunk:
            params.extend([
                h["symbol"],
                h["source"],
                h["earliest_date"],
                h["latest_date"],
                h["bars_count"],
                h["ohlcv_gz_b64"],
                updated_at,
            ])
        res = post_d1(sql, params)
        meta = (res.get("result") or [{}])[0].get("meta") or {}
        return len(chunk), meta.get("size_after")

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(upload_hist_chunk, ch): ch for ch in hist_chunks}
        for fut in concurrent.futures.as_completed(futures):
            ch = futures[fut]
            try:
                cnt, sz = fut.result()
                hist_written += cnt
                if sz:
                    last_db_size = sz
                if hist_written % 200 < hist_chunk_size or hist_written == len(hist_items):
                    print(f"  D1 klse_history_20y uploaded: {hist_written}/{len(hist_items)}", flush=True)
            except Exception as exc:
                errors.append(f"{[h['symbol'] for h in ch]}: {exc}")

    return {
        "d1_universe_rows": univ_written,
        "d1_history_rows": hist_written,
        "d1_size_after_bytes": last_db_size,
        "d1_errors": errors[:10],
    }


def _build_processed_entry(
    item: Dict[str, Any],
    raw_df: pd.DataFrame,
    source: str,
) -> Optional[Dict[str, Any]]:
    if raw_df is None or raw_df.empty:
        return None
    clean_df, _ = clean_ohlcv_dataframe(raw_df)
    if clean_df.empty:
        return None
    enriched = compute_indicators(clean_df)
    last_row = enriched.iloc[-1]
    close_now = _clean_num(last_row["close"], 4)
    sma20 = _clean_num(last_row.get("sma20"), 4)
    sma50 = _clean_num(last_row.get("sma50"), 4)
    rsi14 = _clean_num(last_row.get("rsi14"), 2)
    trend = (
        "UPTREND"
        if (close_now and sma20 and sma50 and close_now > sma20 > sma50)
        else (
            "DOWNTREND"
            if (close_now and sma20 and sma50 and close_now < sma20 < sma50)
            else "CONSOLIDATION"
        )
    )
    compact_bars = [
        [
            ts.strftime("%Y-%m-%d"),
            _clean_num(r["open"], 4),
            _clean_num(r["high"], 4),
            _clean_num(r["low"], 4),
            _clean_num(r["close"], 4),
            int(r["volume"]),
        ]
        for ts, r in enriched.iterrows()
    ]
    earliest_date = compact_bars[0][0]
    latest_date = compact_bars[-1][0]
    raw_json = json.dumps(compact_bars, separators=(",", ":")).encode("utf-8")
    gz_b64 = base64.b64encode(gzip.compress(raw_json, compresslevel=6)).decode("ascii")
    updated_price = item.get("price") if item.get("price") is not None else close_now
    updated_vol = item.get("volume") if (item.get("volume") and item.get("volume") > 0) else compact_bars[-1][5]
    return {
        "meta": {
            **item,
            "price": updated_price,
            "volume": updated_vol,
            "rsi14": rsi14,
            "sma20": sma20,
            "sma50": sma50,
            "trend": trend,
            "bars_count": len(compact_bars),
            "earliest_date": earliest_date,
            "latest_date": latest_date,
            "data_source": source,
        },
        "history": {
            "symbol": item["symbol"],
            "source": source,
            "earliest_date": earliest_date,
            "latest_date": latest_date,
            "bars_count": len(compact_bars),
            "ohlcv_gz_b64": gz_b64,
        },
        "raw_bytes": len(raw_json),
        "gz_bytes": len(gz_b64),
    }


def main() -> None:
    import argparse

    parser = argparse.ArgumentParser(description="KLSE 20-year universe backfill & D1 ingestion")
    parser.add_argument(
        "--upgrade-udf",
        action="store_true",
        help="Upgrade non-UDF rows in local_d1.sqlite using gentle 2-worker KLSE UDF retry",
    )
    parser.add_argument(
        "--upgrade-yfinance",
        action="store_true",
        help="Batch-upgrade pre-2015 TradeWizard-capped stocks via yfinance (.KL, 2005->2026)",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=0,
        help="Optional max candidates to process in upgrade mode",
    )
    args = parser.parse_args()

    t0 = time.time()
    cfg = load_config()
    db_path = ROOT_DIR / "data" / "local_d1.sqlite"

    if args.upgrade_yfinance and db_path.exists():
        tried_path = ROOT_DIR / "data" / "yf_tried.json"
        tried_set = set()
        if tried_path.exists():
            try:
                tried_set = set(json.loads(tried_path.read_text(encoding="utf-8")))
            except Exception:
                tried_set = set()

        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM klse_universe WHERE data_source = 'tradewizard_ohlcv' AND earliest_date <= '2015-01-05'"
        ).fetchall()
        conn.close()
        items = [dict(r) for r in rows if r["symbol"] not in tried_set]
        if args.limit > 0:
            items = items[: args.limit]
        print(f"yfinance 20Y batch upgrade candidates: {len(items)} (skipped {len(rows) - len([r for r in rows if r['symbol'] not in tried_set])} tried)", flush=True)

        t1 = time.time()
        upgraded_total = 0
        pending: List[Dict[str, Any]] = []
        batch_size = 35
        total_local = 0
        total_d1_hist = 0
        last_d1_size = None

        def flush_pending(buf: List[Dict[str, Any]]) -> None:
            nonlocal total_local, total_d1_hist, last_d1_size
            tried_path.parent.mkdir(parents=True, exist_ok=True)
            tried_path.write_text(json.dumps(sorted(tried_set)), encoding="utf-8")
            if not buf:
                return
            ts_now = datetime.now(timezone.utc).isoformat()
            total_local += _save_local_sqlite(buf, ts_now)
            if cfg.d1_configured:
                d1_r = _upload_batch_to_d1(cfg, buf, ts_now)
                total_d1_hist += d1_r.get("d1_history_rows", 0)
                if d1_r.get("d1_size_after_bytes"):
                    last_d1_size = d1_r["d1_size_after_bytes"]
            buf.clear()

        for i in range(0, len(items), batch_size):
            chunk = items[i : i + batch_size]
            yf_syms = [f"{it['symbol']}.KL" for it in chunk]
            try:
                df = yf.download(
                    yf_syms,
                    start="2005-01-01",
                    interval="1d",
                    group_by="ticker",
                    auto_adjust=False,
                    progress=False,
                    threads=True,
                )
            except Exception:
                for it in chunk:
                    tried_set.add(it["symbol"])
                flush_pending(pending)
                continue

            for it in chunk:
                tried_set.add(it["symbol"])
                yk = f"{it['symbol']}.KL"
                sub = df[yk] if (len(yf_syms) > 1 and yk in df) else (df if len(yf_syms) == 1 else pd.DataFrame())
                entry = _build_processed_entry(it, sub, "yfinance")
                if entry and entry["meta"]["earliest_date"] < (it.get("earliest_date") or "9999-99-99"):
                    pending.append(entry)
                    upgraded_total += 1

            done = min(i + batch_size, len(items))
            print(
                f"  yfinance batch: {done}/{len(items)} | upgraded={upgraded_total} ({time.time()-t1:.1f}s)",
                flush=True,
            )
            if len(pending) >= 70 or done == len(items):
                flush_pending(pending)
                print(
                    f"  Checkpoint flushed -> local_rows={total_local}, d1_hist_rows={total_d1_hist}",
                    flush=True,
                )

        conn = sqlite3.connect(db_path)
        summary_rows = conn.execute(
            "SELECT source, COUNT(*), MIN(earliest_date), MAX(latest_date), ROUND(AVG(bars_count), 1), SUM(bars_count) FROM klse_history_20y GROUP BY source"
        ).fetchall()
        conn.close()
        print(json.dumps({
            "upgradedStocks": upgraded_total,
            "localSqliteRowsWritten": total_local,
            "d1HistoryRowsUpdated": total_d1_hist,
            "d1SizeAfterBytes": last_d1_size,
            "finalSourceDistribution": [
                {
                    "source": r[0],
                    "stocks": r[1],
                    "minEarliest": r[2],
                    "maxLatest": r[3],
                    "avgBars": r[4],
                    "totalBars": r[5],
                }
                for r in summary_rows
            ],
        }, indent=2, ensure_ascii=False))
        return

    if args.upgrade_udf and db_path.exists():
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM klse_universe WHERE data_source IS NULL OR data_source != 'klsescreener_udf'"
        ).fetchall()
        conn.close()
        items = [dict(r) for r in rows]
        catalog_stats = {"mode": "upgrade_udf", "candidates": len(items)}
        print(f"Upgrade candidates ({time.time()-t0:.1f}s):", json.dumps(catalog_stats), flush=True)

        t1 = time.time()
        upgraded: List[Dict[str, Any]] = []
        done = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures = {
                pool.submit(_fetch_20y_history_for_item, it, 22, True): it for it in items
            }
            for fut in concurrent.futures.as_completed(futures):
                orig = futures[fut]
                res = fut.result()
                done += 1
                new_cnt = res["meta"].get("bars_count") or 0
                old_cnt = orig.get("bars_count") or 0
                new_earliest = res["meta"].get("earliest_date") or "9999-99-99"
                old_earliest = orig.get("earliest_date") or "9999-99-99"
                if res["history"] is not None and (new_earliest < old_earliest or new_cnt > old_cnt):
                    upgraded.append(res)
                if done % 100 == 0 or done == len(items):
                    print(
                        f"  UDF upgrade checked: {done}/{len(items)} | upgraded={len(upgraded)} ({time.time()-t1:.1f}s)",
                        flush=True,
                    )

        updated_at = datetime.now(timezone.utc).isoformat()
        local_rows = _save_local_sqlite(upgraded, updated_at) if upgraded else 0
        d1_report = _upload_batch_to_d1(cfg, upgraded, updated_at) if (upgraded and cfg.d1_configured) else {}

        conn = sqlite3.connect(db_path)
        summary_rows = conn.execute(
            "SELECT source, COUNT(*), MIN(earliest_date), MAX(latest_date), ROUND(AVG(bars_count), 1), SUM(bars_count) FROM klse_history_20y GROUP BY source"
        ).fetchall()
        conn.close()
        print(json.dumps({
            "updatedAt": updated_at,
            "upgradedStocks": len(upgraded),
            "localSqliteRowsWritten": local_rows,
            "d1": d1_report,
            "finalSourceDistribution": [
                {
                    "source": r[0],
                    "stocks": r[1],
                    "minEarliest": r[2],
                    "maxLatest": r[3],
                    "avgBars": r[4],
                    "totalBars": r[5],
                }
                for r in summary_rows
            ],
        }, indent=2, ensure_ascii=False))
        return

    items, catalog_stats = fetch_klse_universe_catalog()
    print(f"Catalog ready ({time.time()-t0:.1f}s):", json.dumps(catalog_stats), flush=True)

    t1 = time.time()
    results: List[Dict[str, Any]] = []
    total = len(items)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(_fetch_20y_history_for_item, it): it["symbol"] for it in items}
        for fut in concurrent.futures.as_completed(futures):
            results.append(fut.result())
            done = len(results)
            if done % 200 == 0 or done == total:
                print(f"  Fetched 20Y history: {done}/{total} ({time.time()-t1:.1f}s)", flush=True)

    fetch_sec = round(time.time() - t1, 2)
    with_hist = [r for r in results if r["history"] is not None]
    total_bars = sum(r["history"]["bars_count"] for r in with_hist)
    total_raw_mb = round(sum(r["raw_bytes"] for r in with_hist) / (1024 * 1024), 2)
    total_gz_mb = round(sum(r["gz_bytes"] for r in with_hist) / (1024 * 1024), 2)
    udf_count = sum(1 for r in with_hist if r["history"]["source"] == "klsescreener_udf")
    tw_count = sum(1 for r in with_hist if r["history"]["source"] == "tradewizard_ohlcv")

    updated_at = datetime.now(timezone.utc).isoformat()
    local_rows = _save_local_sqlite(results, updated_at)
    print(f"Local SQLite written: {local_rows} rows", flush=True)

    d1_report: Dict[str, Any] = {}
    if cfg.d1_configured:
        t2 = time.time()
        d1_report = _upload_batch_to_d1(cfg, results, updated_at)
        d1_report["d1_upload_seconds"] = round(time.time() - t2, 2)

    report = {
        "updatedAt": updated_at,
        "catalog": catalog_stats,
        "fetchSeconds": fetch_sec,
        "stocksWithHistory": len(with_hist),
        "stocksWithoutHistory": len(results) - len(with_hist),
        "sourceBreakdown": {"klsescreener_udf": udf_count, "tradewizard_ohlcv": tw_count},
        "totalDailyBars": total_bars,
        "rawJsonMB": total_raw_mb,
        "compressedGzB64MB": total_gz_mb,
        "localSqliteRowsWritten": local_rows,
        "d1": d1_report,
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
