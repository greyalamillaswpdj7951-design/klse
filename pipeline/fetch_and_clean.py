"""Fetch market OHLCV data, clean anomalies, and compute technical indicators."""

from __future__ import annotations

import hashlib
import math
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import requests
import yfinance as yf

from pipeline.config import KLSE_NAMES

KLSE_MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.127 Mobile Safari/537.36"
)
KLSE_DEFAULT_USER_ID = "246196"
KLSE_DEFAULT_ACCESS_TOKEN = (
    "1U19FRbp469Ze1mJ260IfzeKwT2Fg7a81k909JOgF7YO56IoOuGhW66do1HDD53b45I1Muk3wlw9Rhk3dgF3ry6fn2Pt3o158AozRwvQs4p70v0Z1qHGg0QHp475DTIL5nhg3tAvAoAQk6P94P4Mt2BGazs3X6yALHzfbE68kemaQ33Lvk9432mZ7iL3LIYWXi2msT1MsIGjO1g2lC6sll68jc041M448Y3B82c138x97w9AX9B0L2GRGdK2K8S2"
)
KLSE_DEFAULT_BUILD = "20211112"
KLSE_SYMBOL_RE = re.compile(r"^[A-Z0-9]{1,12}$")


@dataclass
class TickerDataset:
    symbol: str
    source: str
    bars: List[Dict[str, Any]]
    latest_bar: Dict[str, Any]
    summary: Dict[str, Any]
    quality_report: Dict[str, Any]


def clean_ohlcv_dataframe(df: pd.DataFrame) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """Clean raw OHLCV dataframe: normalize columns, deduplicate, drop bad prices, sort."""
    if df is None or df.empty:
        return pd.DataFrame(), {"raw_rows": 0, "clean_rows": 0, "dropped_rows": 0}

    work = df.copy()
    # Handle MultiIndex columns returned by newer yfinance versions
    if isinstance(work.columns, pd.MultiIndex):
        work.columns = [c[0] for c in work.columns]

    rename_map = {c: str(c).strip().lower() for c in work.columns}
    work = work.rename(columns=rename_map)

    required = ["open", "high", "low", "close", "volume"]
    for col in required:
        if col not in work.columns:
            raise ValueError(f"Missing required OHLCV column: {col}")

    raw_rows = len(work)

    if not isinstance(work.index, pd.DatetimeIndex):
        work.index = pd.to_datetime(work.index, errors="coerce")
    work = work[~work.index.isna()]
    if work.index.tz is not None:
        work.index = work.index.tz_convert("UTC").tz_localize(None)

    # Deduplicate timestamps (keep latest) and sort chronologically
    work = work[~work.index.duplicated(keep="last")].sort_index()

    for col in required:
        work[col] = pd.to_numeric(work[col], errors="coerce")

    # Drop missing or non-positive prices
    work = work.dropna(subset=["open", "high", "low", "close"])
    work = work[
        (work["open"] > 0)
        & (work["high"] > 0)
        & (work["low"] > 0)
        & (work["close"] > 0)
    ]
    work["volume"] = work["volume"].fillna(0).clip(lower=0)

    # Enforce OHLC envelope sanity: high >= max(open, close, low), low <= min(open, close)
    work["high"] = work[["high", "open", "close", "low"]].max(axis=1)
    work["low"] = work[["low", "open", "close"]].min(axis=1)

    clean_rows = len(work)
    return work, {
        "raw_rows": raw_rows,
        "clean_rows": clean_rows,
        "dropped_rows": max(0, raw_rows - clean_rows),
    }


def compute_indicators(df: pd.DataFrame) -> pd.DataFrame:
    """Compute SMA, EMA, RSI14, MACD, Bollinger Bands, ATR14, and volatility."""
    out = df.copy()
    close = out["close"]
    high = out["high"]
    low = out["low"]
    prev_close = close.shift(1)

    out["ret_1d_pct"] = close.pct_change() * 100.0
    out["sma20"] = close.rolling(window=20, min_periods=20).mean()
    out["sma50"] = close.rolling(window=50, min_periods=50).mean()
    out["ema12"] = close.ewm(span=12, adjust=False).mean()
    out["ema26"] = close.ewm(span=26, adjust=False).mean()

    # MACD (12, 26, 9)
    out["macd"] = out["ema12"] - out["ema26"]
    out["macd_signal"] = out["macd"].ewm(span=9, adjust=False).mean()
    out["macd_hist"] = out["macd"] - out["macd_signal"]

    # Wilder RSI (14)
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = gain.ewm(alpha=1.0 / 14.0, min_periods=14, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / 14.0, min_periods=14, adjust=False).mean()
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    out["rsi14"] = 100.0 - (100.0 / (1.0 + rs))
    out.loc[avg_loss == 0.0, "rsi14"] = 100.0

    # Bollinger Bands (20, 2)
    bb_std = close.rolling(window=20, min_periods=20).std(ddof=0)
    out["bb_mid"] = out["sma20"]
    out["bb_upper"] = out["bb_mid"] + 2.0 * bb_std
    out["bb_lower"] = out["bb_mid"] - 2.0 * bb_std

    # ATR (14)
    tr = pd.concat(
        [
            high - low,
            (high - prev_close).abs(),
            (low - prev_close).abs(),
        ],
        axis=1,
    ).max(axis=1)
    out["atr14"] = tr.ewm(alpha=1.0 / 14.0, min_periods=14, adjust=False).mean()

    # Volume SMA & Annualized 20D Realized Volatility
    out["vol_sma20"] = out["volume"].rolling(window=20, min_periods=20).mean()
    out["vol_20d_ann"] = close.pct_change().rolling(20, min_periods=20).std() * math.sqrt(252.0) * 100.0

    return out


def _clean_num(val: Any, digits: int = 2) -> Optional[float]:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def dataframe_to_bars(df: pd.DataFrame) -> List[Dict[str, Any]]:
    bars: List[Dict[str, Any]] = []
    for ts, row in df.iterrows():
        bars.append(
            {
                "date": ts.strftime("%Y-%m-%d"),
                "open": _clean_num(row["open"], 4),
                "high": _clean_num(row["high"], 4),
                "low": _clean_num(row["low"], 4),
                "close": _clean_num(row["close"], 4),
                "volume": int(row["volume"]),
                "ret1d": _clean_num(row.get("ret_1d_pct"), 2),
                "sma20": _clean_num(row.get("sma20"), 4),
                "sma50": _clean_num(row.get("sma50"), 4),
                "ema12": _clean_num(row.get("ema12"), 4),
                "ema26": _clean_num(row.get("ema26"), 4),
                "rsi14": _clean_num(row.get("rsi14"), 2),
                "macd": _clean_num(row.get("macd"), 4),
                "macdSignal": _clean_num(row.get("macd_signal"), 4),
                "macdHist": _clean_num(row.get("macd_hist"), 4),
                "bbUpper": _clean_num(row.get("bb_upper"), 4),
                "bbMid": _clean_num(row.get("bb_mid"), 4),
                "bbLower": _clean_num(row.get("bb_lower"), 4),
                "atr14": _clean_num(row.get("atr14"), 4),
                "volSma20": _clean_num(row.get("vol_sma20"), 0),
                "vol20dAnn": _clean_num(row.get("vol_20d_ann"), 2),
            }
        )
    return bars


def _generate_synthetic_ohlcv(symbol: str, days: int = 420) -> pd.DataFrame:
    """Deterministic realistic fallback ONLY if live KLSE UDF / Yahoo Finance fetch is unavailable."""
    seed = int(hashlib.sha256(symbol.encode()).hexdigest()[:8], 16)
    rng = np.random.default_rng(seed)
    base_prices = {
        "1155": 10.12,
        "1295": 4.45,
        "5347": 13.80,
        "5183": 4.95,
        "5296": 1.85,
        "5102": 3.40,
        "0166": 2.95,
        "FBMKLCI": 1610.0,
        "SPY": 540.0,
        "QQQ": 465.0,
        "NVDA": 115.0,
    }
    p = base_prices.get(symbol, 2.50)
    end_dt = datetime.now(timezone.utc).date()
    dates = pd.bdate_range(end=end_dt, periods=max(days, 260))

    rows = []
    for _ in dates:
        drift = 0.0004
        shock = rng.normal(drift, 0.013)
        open_p = p * (1.0 + rng.normal(0.0, 0.003))
        close_p = max(0.01, p * math.exp(shock))
        high_p = max(open_p, close_p) * (1.0 + abs(rng.normal(0.0, 0.006)))
        low_p = max(0.005, min(open_p, close_p) * (1.0 - abs(rng.normal(0.0, 0.006))))
        vol = int(rng.integers(1_500_000, 28_000_000))
        rows.append(
            {
                "Open": open_p,
                "High": high_p,
                "Low": low_p,
                "Close": close_p,
                "Volume": vol,
            }
        )
        p = close_p
    return pd.DataFrame(rows, index=dates)


def _fetch_klse_session_cookies(symbol: str = "5102") -> Optional[requests.Session]:
    """Lazy HTML session handshake ONLY if direct UDF access returns 401/403/error."""
    sess = requests.Session()
    auth_url = (
        f"https://mobapp.klsescreener.com/v2/charting/chart/{symbol}"
        f"?type=mobile&load_last_chart=1&autosave_chart=0"
        f"&user_id={KLSE_DEFAULT_USER_ID}&access_token={KLSE_DEFAULT_ACCESS_TOKEN}&build={KLSE_DEFAULT_BUILD}"
    )
    try:
        sess.get(
            auth_url,
            headers={"User-Agent": KLSE_MOBILE_UA, "Accept": "text/html,*/*;q=0.8"},
            timeout=6.0,
        )
        return sess
    except Exception:
        return None


def _fetch_klse_udf_symbol_meta(symbol: str) -> Dict[str, str]:
    default_short, default_company = KLSE_NAMES.get(symbol, (symbol, symbol))
    meta = {
        "stockName": default_short,
        "companyName": default_company,
        "exchange": "KLSE",
    }
    try:
        resp = requests.get(
            f"https://mobapp.klsescreener.com/v2/trading_view/symbols?symbol={symbol}",
            headers={
                "User-Agent": KLSE_MOBILE_UA,
                "Referer": f"https://mobapp.klsescreener.com/v2/charting/chart/{symbol}",
            },
            timeout=4.0,
        )
        if resp.ok:
            info = resp.json()
            if isinstance(info, dict) and (info.get("name") or info.get("description")):
                meta["stockName"] = str(info.get("name") or default_short)
                meta["companyName"] = str(info.get("description") or meta["stockName"])
                meta["exchange"] = str(info.get("exchange") or "KLSE")
    except Exception:
        pass
    return meta


def _fetch_klse_udf_daily(symbol: str, lookback_days: int = 420) -> pd.DataFrame:
    """Direct KLSE Screener UDF daily OHLCV fetch aligned to MYT (UTC+8)."""
    if not KLSE_SYMBOL_RE.match(symbol):
        return pd.DataFrame()
    now_sec = int(datetime.now(timezone.utc).timestamp())
    countback = max(120, min(2500, lookback_days))
    from_sec = now_sec - max(countback * 86400 * 2, 21 * 86400)
    to_sec = now_sec + 86400
    url = (
        f"https://mobapp.klsescreener.com/v2/trading_view/history"
        f"?symbol={symbol}&resolution=D&from={from_sec}&to={to_sec}&countback={countback}"
    )
    headers = {
        "User-Agent": KLSE_MOBILE_UA,
        "Accept": "application/json, text/plain, */*",
        "Referer": f"https://mobapp.klsescreener.com/v2/charting/chart/{symbol}",
    }

    try:
        resp = requests.get(url, headers=headers, timeout=6.5)
        data = resp.json() if resp.content else {}
        if resp.status_code in (401, 403) or (isinstance(data, dict) and data.get("s") == "error"):
            sess = _fetch_klse_session_cookies(symbol)
            if sess is not None:
                resp = sess.get(url, headers=headers, timeout=6.5)
                data = resp.json() if resp.content else {}
    except Exception:
        return pd.DataFrame()

    if not isinstance(data, dict) or data.get("s") != "ok":
        return pd.DataFrame()

    ts_list = data.get("t") or []
    closes = data.get("c") or []
    opens = data.get("o") or []
    highs = data.get("h") or []
    lows = data.get("l") or []
    vols = data.get("v") or []
    if not ts_list or not closes:
        return pd.DataFrame()

    myt_tz = timezone(timedelta(hours=8))
    dates = []
    rows = []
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
            rows.append(
                {
                    "Open": o_val,
                    "High": max(o_val, c_val, h_val),
                    "Low": min(o_val, c_val, l_val) if l_val > 0 else min(o_val, c_val),
                    "Close": c_val,
                    "Volume": max(0.0, v_val),
                }
            )
        except Exception:
            continue

    if not rows:
        return pd.DataFrame()
    return pd.DataFrame(rows, index=pd.DatetimeIndex(dates))


def is_yfinance_reachable(timeout: float = 2.5) -> bool:
    """Fast HTTPS probe for KLSE UDF or Yahoo Finance reachability."""
    for test_url in (
        "https://mobapp.klsescreener.com/v2/trading_view/symbols?symbol=1155",
        "https://query2.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=1d",
    ):
        try:
            resp = requests.get(
                test_url,
                headers={"User-Agent": KLSE_MOBILE_UA},
                timeout=timeout,
            )
            if resp.status_code == 200:
                return True
        except Exception:
            continue
    return False


def _is_klse_code(symbol: str) -> bool:
    return bool(re.match(r"^\d{4}[A-Z0-9]{0,4}$", symbol)) or symbol == "FBMKLCI"


def _fetch_tradewizard_smart_money(symbol: str, ref_price: float = 0.0) -> Optional[Dict[str, Any]]:
    """Fetch TradeWizard L2 institutional block flow (buyXL/buyXXL vs sellXL/sellXXL)."""
    import json
    from urllib.parse import quote

    headers = {
        "Origin": "https://www.thetradewizard.com",
        "Referer": "https://www.thetradewizard.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36",
    }
    url = (
        "https://s1.thetradewizard.com/v1/ticker.trades.agg?input="
        + quote(json.dumps({"ticker": symbol}))
    )
    try:
        resp = requests.get(url, headers=headers, timeout=6.0)
        if not resp.ok:
            return None
        rows = (resp.json().get("result") or {}).get("data") or []
        if not rows:
            return None

        smart_buy_shares = 0.0
        smart_sell_shares = 0.0
        smart_buy_rm = 0.0
        smart_sell_rm = 0.0
        total_buy_vol = 0.0
        total_vol = 0.0

        def _sf(v: Any) -> float:
            try:
                f = float(v)
                return f if math.isfinite(f) else 0.0
            except (TypeError, ValueError):
                return 0.0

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

        smart_net_rm = smart_buy_rm - smart_sell_rm
        active_buy_ratio = round((total_buy_vol / total_vol) * 100.0, 1) if total_vol > 0 else 50.0
        total_smart = smart_buy_shares + smart_sell_shares
        churn = min(smart_buy_shares, smart_sell_shares) / total_smart if total_smart > 0 else 0.0
        px_ref = ref_price if ref_price > 0 else float(rows[0].get("price") or 0)

        if smart_net_rm < -200000:
            status = f"🚨 惡性出貨 (淨砸 RM {abs(smart_net_rm) / 10000:.1f}萬)"
        elif smart_buy_shares == 0 and smart_sell_shares == 0:
            status = "💤 零主力 (純散戶自嗨)"
        elif smart_buy_shares > 0 and smart_sell_shares == 0:
            status = f"💎 零大拋單淨搶籌 (+RM {smart_net_rm / 10000:.1f}萬)"
        elif churn >= 0.40 and abs(smart_net_rm) < total_smart * px_ref * 0.15:
            status = f"⚠️ 左手倒右手嫌疑 (對倒率 {churn * 100:.0f}%)"
        elif smart_net_rm > 0:
            status = f"✅ 主力真金流入 (+RM {smart_net_rm / 10000:.1f}萬)"
        else:
            status = f"🔻 主力微弱流出 (-RM {abs(smart_net_rm) / 10000:.1f}萬)"

        return {
            "smartNetRm": round(smart_net_rm),
            "activeBuyRatio": active_buy_ratio,
            "churn": round(churn, 3),
            "smartMoneyStatus": status,
        }
    except Exception:
        return None


def fetch_ticker_dataset(
    symbol: str,
    lookback_days: int = 420,
    *,
    allow_network: bool = True,
) -> TickerDataset:
    """Fetch OHLCV via KLSE Screener UDF (for Bursa tickers) or yfinance, clean, and compute indicators."""
    sym = symbol.strip().upper()
    end_dt = datetime.now(timezone.utc)
    start_dt = end_dt - timedelta(days=lookback_days)
    source = "klsescreener_udf" if _is_klse_code(sym) else "yfinance"
    raw_df = pd.DataFrame()
    meta = {
        "stockName": KLSE_NAMES.get(sym, (sym, sym))[0],
        "companyName": KLSE_NAMES.get(sym, (sym, sym))[1],
        "exchange": "KLSE" if _is_klse_code(sym) else "US",
    }

    if allow_network:
        if _is_klse_code(sym):
            raw_df = _fetch_klse_udf_daily(sym, lookback_days=lookback_days)
            meta = _fetch_klse_udf_symbol_meta(sym)

        if raw_df is None or raw_df.empty or len(raw_df) < 30:
            yf_ticker = f"{sym}.KL" if re.match(r"^\d{4}$", sym) else (
                "^KLSE" if sym == "FBMKLCI" else sym
            )
            try:
                raw_df = yf.download(
                    yf_ticker,
                    start=start_dt.strftime("%Y-%m-%d"),
                    end=(end_dt + timedelta(days=1)).strftime("%Y-%m-%d"),
                    interval="1d",
                    auto_adjust=True,
                    progress=False,
                    threads=False,
                )
                if raw_df is not None and len(raw_df) >= 30:
                    source = "yfinance"
            except Exception:
                raw_df = pd.DataFrame()

    if raw_df is None or raw_df.empty or len(raw_df) < 30:
        source = "synthetic_fallback"
        raw_df = _generate_synthetic_ohlcv(sym, days=lookback_days)

    clean_df, quality = clean_ohlcv_dataframe(raw_df)
    enriched_df = compute_indicators(clean_df)
    bars = dataframe_to_bars(enriched_df)
    latest = bars[-1]
    prev = bars[-2] if len(bars) >= 2 else latest

    close_now = latest["close"] or 0.0
    close_20 = bars[-21]["close"] if len(bars) >= 21 else bars[0]["close"]
    ret_20d = round(((close_now / close_20) - 1.0) * 100.0, 2) if close_20 else 0.0

    sma20 = latest.get("sma20")
    sma50 = latest.get("sma50")
    rsi14 = latest.get("rsi14")
    macd_hist = latest.get("macdHist")

    trend = "UPTREND" if (sma20 and sma50 and close_now > sma20 > sma50) else (
        "DOWNTREND" if (sma20 and sma50 and close_now < sma20 < sma50) else "CONSOLIDATION"
    )
    sm = (
        _fetch_tradewizard_smart_money(sym, close_now)
        if (allow_network and _is_klse_code(sym) and sym != "FBMKLCI")
        else None
    )

    summary = {
        "symbol": sym,
        "stockName": meta["stockName"],
        "companyName": meta["companyName"],
        "exchange": meta["exchange"],
        "source": source,
        "asOfDate": latest["date"],
        "close": close_now,
        "prevClose": prev["close"],
        "changePct1d": latest.get("ret1d") or 0.0,
        "changePct20d": ret_20d,
        "volume": latest["volume"],
        "volRatio": (
            round(latest["volume"] / latest["volSma20"], 2)
            if latest.get("volSma20")
            else 1.0
        ),
        "sma20": sma20,
        "sma50": sma50,
        "rsi14": rsi14,
        "macd": latest.get("macd"),
        "macdHist": macd_hist,
        "atr14": latest.get("atr14"),
        "vol20dAnn": latest.get("vol20dAnn"),
        "trend": trend,
        "barCount": len(bars),
        "smartNetRm": sm["smartNetRm"] if sm else None,
        "activeBuyRatio": sm["activeBuyRatio"] if sm else None,
        "churn": sm["churn"] if sm else None,
        "smartMoneyStatus": sm["smartMoneyStatus"] if sm else None,
    }

    return TickerDataset(
        symbol=sym,
        source=source,
        bars=bars,
        latest_bar=latest,
        summary=summary,
        quality_report=quality,
    )
