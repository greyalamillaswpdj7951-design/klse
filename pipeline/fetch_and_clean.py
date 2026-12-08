"""Fetch market OHLCV data, clean anomalies, and compute technical indicators."""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import yfinance as yf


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
                "open": _clean_num(row["open"], 2),
                "high": _clean_num(row["high"], 2),
                "low": _clean_num(row["low"], 2),
                "close": _clean_num(row["close"], 2),
                "volume": int(row["volume"]),
                "ret1d": _clean_num(row.get("ret_1d_pct"), 2),
                "sma20": _clean_num(row.get("sma20"), 2),
                "sma50": _clean_num(row.get("sma50"), 2),
                "ema12": _clean_num(row.get("ema12"), 2),
                "ema26": _clean_num(row.get("ema26"), 2),
                "rsi14": _clean_num(row.get("rsi14"), 2),
                "macd": _clean_num(row.get("macd"), 3),
                "macdSignal": _clean_num(row.get("macd_signal"), 3),
                "macdHist": _clean_num(row.get("macd_hist"), 3),
                "bbUpper": _clean_num(row.get("bb_upper"), 2),
                "bbMid": _clean_num(row.get("bb_mid"), 2),
                "bbLower": _clean_num(row.get("bb_lower"), 2),
                "atr14": _clean_num(row.get("atr14"), 2),
                "volSma20": _clean_num(row.get("vol_sma20"), 0),
                "vol20dAnn": _clean_num(row.get("vol_20d_ann"), 2),
            }
        )
    return bars


def _generate_synthetic_ohlcv(symbol: str, days: int = 420) -> pd.DataFrame:
    """Deterministic realistic fallback ONLY if live Yahoo Finance fetch is unavailable."""
    seed = int(hashlib.sha256(symbol.encode()).hexdigest()[:8], 16)
    rng = np.random.default_rng(seed)
    base_prices = {
        "SPY": 540.0,
        "QQQ": 465.0,
        "NVDA": 115.0,
        "AAPL": 215.0,
        "MSFT": 420.0,
        "TSLA": 245.0,
        "META": 510.0,
    }
    p = base_prices.get(symbol, 150.0)
    end_dt = datetime.now(timezone.utc).date()
    dates = pd.bdate_range(end=end_dt, periods=max(days, 260))

    rows = []
    for _ in dates:
        drift = 0.00055
        shock = rng.normal(drift, 0.014)
        open_p = p * (1.0 + rng.normal(0.0, 0.003))
        close_p = max(1.0, p * math.exp(shock))
        high_p = max(open_p, close_p) * (1.0 + abs(rng.normal(0.0, 0.006)))
        low_p = max(0.5, min(open_p, close_p) * (1.0 - abs(rng.normal(0.0, 0.006))))
        vol = int(rng.integers(15_000_000, 85_000_000))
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


def is_yfinance_reachable(timeout: float = 2.5) -> bool:
    """Fast HTTPS probe so restricted sandboxes fall back in <=2.5s instead of 70s."""
    import urllib.request

    req = urllib.request.Request(
        "https://query2.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=1d",
        headers={"User-Agent": "Mozilla/5.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def fetch_ticker_dataset(
    symbol: str,
    lookback_days: int = 420,
    *,
    allow_network: bool = True,
) -> TickerDataset:
    """Fetch OHLCV via yfinance (with clean fallback), clean, and compute indicators."""
    end_dt = datetime.now(timezone.utc)
    start_dt = end_dt - timedelta(days=lookback_days)
    source = "yfinance"
    raw_df = pd.DataFrame()

    if allow_network:
        try:
            raw_df = yf.download(
                symbol,
                start=start_dt.strftime("%Y-%m-%d"),
                end=(end_dt + timedelta(days=1)).strftime("%Y-%m-%d"),
                interval="1d",
                auto_adjust=True,
                progress=False,
                threads=False,
            )
        except Exception:
            raw_df = pd.DataFrame()

    if raw_df is None or raw_df.empty or len(raw_df) < 30:
        source = "synthetic_fallback"
        raw_df = _generate_synthetic_ohlcv(symbol, days=lookback_days)

    clean_df, quality = clean_ohlcv_dataframe(raw_df)
    enriched_df = compute_indicators(clean_df)
    bars = dataframe_to_bars(enriched_df)
    latest = bars[-1]
    prev = bars[-2] if len(bars) >= 2 else latest

    close_now = latest["close"] or 0.0
    close_20 = bars[-21]["close"] if len(bars) >= 21 else bars[0]["close"]
    ret_20d = round(((close_now / close_20) - 1.0) * 100.0, 2) if close_20 else 0.0

    # Derive rule-based quant posture before AI Agent commentary
    sma20 = latest.get("sma20")
    sma50 = latest.get("sma50")
    rsi14 = latest.get("rsi14")
    macd_hist = latest.get("macdHist")

    trend = "UPTREND" if (sma20 and sma50 and close_now > sma20 > sma50) else (
        "DOWNTREND" if (sma20 and sma50 and close_now < sma20 < sma50) else "CONSOLIDATION"
    )
    summary = {
        "symbol": symbol,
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
    }

    return TickerDataset(
        symbol=symbol,
        source=source,
        bars=bars,
        latest_bar=latest,
        summary=summary,
        quality_report=quality,
    )
