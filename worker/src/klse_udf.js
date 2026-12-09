/**
 * KLSE Screener TradingView UDF 多週期 & 權證 K 線代理服務 (經實盤驗證與修正版 · Cloudflare Worker ESM)
 *
 * 對帳修正記錄:
 * 1. 直連優先架構: mobapp.klsescreener.com/v2/trading_view/history 支援無阻塞直連 (<300ms)，
 *    僅在 401/403 或 s==='error' 時才惰性觸發 mobile HTML Cookie 握手，消除首屏超時問題。
 * 2. 真實週線聚合 (1W): 官方 UDF symbolInfo 標註 has_weekly_and_monthly=false，請求 resolution=W 會原樣返回日線(D)！
 *    本服務在 1w 模式下自動拉取長週期日線並按 ISO 交易週嚴格聚合真實週 K (Open=週首開, High=週最高, Low=週最低, Close=週末收, Vol=週總量)。
 * 3. 馬來西亞時區 (UTC+8) 對齊: 分時 K 線統一格式化為 MYT 'YYYY-MM-DD HH:mm'，日/週線為 'YYYY-MM-DD'，
 *    成交量單位與 KLSE 一致 (股數 Shares)。
 */

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.127 Mobile Safari/537.36";

const DEFAULT_USER_ID = "246196";
const DEFAULT_ACCESS_TOKEN =
  "1U19FRbp469Ze1mJ260IfzeKwT2Fg7a81k909JOgF7YO56IoOuGhW66do1HDD53b45I1Muk3wlw9Rhk3dgF3ry6fn2Pt3o158AozRwvQs4p70v0Z1qHGg0QHp475DTIL5nhg3tAvAoAQk6P94P4Mt2BGazs3X6yALHzfbE68kemaQ33Lvk9432mZ7iL3LIYWXi2msT1MsIGjO1g2lC6sll68jc041M448Y3B82c138x97w9AX9B0L2GRGdK2K8S2";
const DEFAULT_BUILD = "20211112";

export const SYMBOL_RE = /^[A-Z0-9]{1,12}$/;

export const TF_CONFIG = {
  "1m":  { udfRes: "1",   barSec: 60,     isIntraday: true,  label: "1分K",   barsPerYear: 245 * 360 },
  "5m":  { udfRes: "5",   barSec: 300,    isIntraday: true,  label: "5分K",   barsPerYear: 245 * 72 },
  "15m": { udfRes: "15",  barSec: 900,    isIntraday: true,  label: "15分K",  barsPerYear: 245 * 24 },
  "30m": { udfRes: "30",  barSec: 1800,   isIntraday: true,  label: "30分K",  barsPerYear: 245 * 12 },
  "1h":  { udfRes: "60",  barSec: 3600,   isIntraday: true,  label: "60分K",  barsPerYear: 245 * 6 },
  "4h":  { udfRes: "240", barSec: 14400,  isIntraday: true,  label: "4小時K", barsPerYear: 245 * 2 },
  "1d":  { udfRes: "D",   barSec: 86400,  isIntraday: false, label: "日K",    barsPerYear: 245 },
  "1w":  { udfRes: "D",   barSec: 604800, isIntraday: false, label: "週K",    barsPerYear: 52, aggregateWeekly: true },
};

let cachedSession = null;
const historyCache = new Map();
const symbolMetaCache = new Map();
const searchCache = new Map();

export function normalizeTimeframe(tf) {
  const raw = String(tf || "1d").trim().toLowerCase();
  if (raw === "d" || raw === "1d" || raw === "day") return "1d";
  if (raw === "w" || raw === "1w" || raw === "week") return "1w";
  if (raw === "1" || raw === "1m") return "1m";
  if (raw === "5" || raw === "5m") return "5m";
  if (raw === "15" || raw === "15m") return "15m";
  if (raw === "30" || raw === "30m") return "30m";
  if (raw === "60" || raw === "1h" || raw === "60m") return "1h";
  if (raw === "240" || raw === "4h") return "4h";
  return "1d";
}

function formatMytTime(unixSec, isIntraday) {
  const mytMs = (Number(unixSec) + 8 * 3600) * 1000;
  const iso = new Date(mytMs).toISOString();
  if (!isIntraday) return iso.slice(0, 10);
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function getIsoWeekKey(dateStr) {
  const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * 將按時間升序排列的日 K 線嚴格聚合為真實 ISO 週 K 線
 */
export function aggregateDailyToWeekly(dailyBars) {
  if (!Array.isArray(dailyBars) || dailyBars.length === 0) return [];
  const weekly = [];
  let curWeekKey = null;
  let curBar = null;

  for (const b of dailyBars) {
    const rawTime = b && (b.time || b.date);
    if (!rawTime) continue;
    const dateKey = rawTime.slice(0, 10);
    const wk = getIsoWeekKey(dateKey);
    if (wk !== curWeekKey) {
      if (curBar) weekly.push(curBar);
      curWeekKey = wk;
      curBar = {
        time: dateKey,
        date: dateKey,
        ts: b.ts || Date.parse(`${dateKey}T00:00:00+08:00`),
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume || 0),
        weekKey: wk,
      };
    } else {
      curBar.time = dateKey;
      curBar.date = dateKey;
      curBar.ts = b.ts || Date.parse(`${dateKey}T00:00:00+08:00`);
      if (Number(b.high) > curBar.high) curBar.high = Number(b.high);
      if (Number(b.low) < curBar.low) curBar.low = Number(b.low);
      curBar.close = Number(b.close);
      curBar.volume += Number(b.volume || 0);
    }
  }
  if (curBar) weekly.push(curBar);
  return weekly;
}

function extractSetCookies(resp) {
  if (resp.headers && typeof resp.headers.getSetCookie === "function") {
    return resp.headers.getSetCookie();
  }
  const raw = resp.headers ? resp.headers.get("set-cookie") : "";
  if (!raw) return [];
  return raw.split(/,(?=\s*[A-Za-z0-9_\-[\]]+=)/);
}

function mergeCookieStrings(existing, setCookies) {
  const jar = new Map();
  if (existing) {
    for (const pair of existing.split(";")) {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (k) jar.set(k, v);
      }
    }
  }
  for (const sc of setCookies) {
    const firstPart = sc.split(";")[0];
    if (!firstPart) continue;
    const idx = firstPart.indexOf("=");
    if (idx > 0) {
      const k = firstPart.slice(0, idx).trim();
      const v = firstPart.slice(idx + 1).trim();
      if (k && v !== "deleted") jar.set(k, v);
    }
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function ensureKlseSession(symbol = "5102", force = false) {
  const now = Date.now();
  if (!force && cachedSession && cachedSession.expiresAt > now && cachedSession.cookieHeader) {
    return cachedSession;
  }
  const authUrl = `https://mobapp.klsescreener.com/v2/charting/chart/${encodeURIComponent(
    symbol
  )}?type=mobile&load_last_chart=1&autosave_chart=0&user_id=${DEFAULT_USER_ID}&access_token=${DEFAULT_ACCESS_TOKEN}&build=${DEFAULT_BUILD}`;

  const resp = await fetch(authUrl, {
    method: "GET",
    headers: { "User-Agent": MOBILE_UA, Accept: "text/html,*/*;q=0.8" },
    redirect: "manual",
    signal: AbortSignal.timeout(6000),
  });
  let cookieHeader = mergeCookieStrings(
    cachedSession ? cachedSession.cookieHeader : "",
    extractSetCookies(resp)
  );
  if (resp.status >= 300 && resp.status < 400 && resp.headers.get("location")) {
    const loc = new URL(resp.headers.get("location"), "https://mobapp.klsescreener.com").toString();
    const resp2 = await fetch(loc, {
      headers: { "User-Agent": MOBILE_UA, Cookie: cookieHeader },
      signal: AbortSignal.timeout(6000),
    });
    cookieHeader = mergeCookieStrings(cookieHeader, extractSetCookies(resp2));
  }
  cachedSession = { cookieHeader, expiresAt: now + 20 * 60 * 1000 };
  return cachedSession;
}

/**
 * 向 KLSE Screener UDF 拉取指定代碼與解析度的 K 線序列
 */
function resolveUdfSymbol(symbolInput) {
  const s = String(symbolInput || "").trim().toUpperCase();
  if (s === "FBMKLCI" || s === "KLCI" || s === "KLSE") return "0200I";
  return s;
}

export async function fetchUdfBars(
  symbolInput,
  timeframe = "1d",
  countback = 500,
  timeoutMs = 6500
) {
  const symbol = resolveUdfSymbol(symbolInput);
  if (!SYMBOL_RE.test(symbol)) {
    throw new Error(`非法馬股或權證代碼: ${symbol}`);
  }
  const tf = normalizeTimeframe(timeframe);
  const cfg = TF_CONFIG[tf];
  const reqCount = cfg.aggregateWeekly
    ? Math.min(2500, Math.max(600, countback * 5 + 50))
    : Math.min(2500, Math.max(120, countback));

  const cacheKey = `${symbol}:${cfg.udfRes}:${reqCount}`;
  const now = Date.now();
  const ttlMs = cfg.isIntraday ? 45_000 : 120_000;
  const hit = historyCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return cfg.aggregateWeekly ? aggregateDailyToWeekly(hit.bars) : hit.bars;
  }

  const nowSec = Math.floor(now / 1000);
  const lookbackMult = cfg.isIntraday ? 16 : 2;
  const fromSec = nowSec - Math.max(reqCount * cfg.barSec * lookbackMult, 21 * 86400);
  const toSec = nowSec + 86400;
  const udfUrl = `https://mobapp.klsescreener.com/v2/trading_view/history?symbol=${encodeURIComponent(
    symbol
  )}&resolution=${encodeURIComponent(cfg.udfRes)}&from=${fromSec}&to=${toSec}&countback=${reqCount}`;

  const doFetch = async (cookieHeader = "") => {
    const headers = {
      "User-Agent": MOBILE_UA,
      Accept: "application/json, text/plain, */*",
      Referer: `https://mobapp.klsescreener.com/v2/charting/chart/${encodeURIComponent(symbol)}`,
    };
    if (cookieHeader) headers.Cookie = cookieHeader;
    const resp = await fetch(udfUrl, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const data = await resp.json();
    return { status: resp.status, data };
  };

  let res = await doFetch(cachedSession ? cachedSession.cookieHeader : "");
  if (res.status === 401 || res.status === 403 || (res.data && res.data.s === "error")) {
    try {
      const sess = await ensureKlseSession(symbol, true);
      res = await doFetch(sess.cookieHeader);
    } catch (_) {
      // keep initial response if fallback session times out
    }
  }

  const raw = res.data;
  if (!raw || raw.s !== "ok" || !Array.isArray(raw.t) || raw.t.length === 0) {
    return [];
  }

  const seenTs = new Set();
  const bars = [];
  for (let i = 0; i < raw.t.length; i++) {
    const sec = Number(raw.t[i]);
    if (!Number.isFinite(sec) || seenTs.has(sec)) continue;
    seenTs.add(sec);
    const close = Number(raw.c?.[i] ?? 0);
    if (!(close > 0)) continue;
    const open = Number(raw.o?.[i] ?? close);
    const high = Math.max(open, close, Number(raw.h?.[i] ?? close));
    const lowRaw = Number(raw.l?.[i] ?? close);
    const low = lowRaw > 0 ? Math.min(open, close, lowRaw) : Math.min(open, close);
    const volume = Math.max(0, Number(raw.v?.[i] ?? 0));
    const formatted = formatMytTime(sec, cfg.isIntraday);
    bars.push({
      time: formatted,
      date: formatted,
      ts: sec * 1000,
      open,
      high,
      low,
      close,
      volume,
    });
  }
  bars.sort((a, b) => a.ts - b.ts);

  historyCache.set(cacheKey, { expiresAt: now + ttlMs, bars });
  return cfg.aggregateWeekly ? aggregateDailyToWeekly(bars) : bars;
}

/**
 * 查詢 UDF 標的元數據 (支援馬股權證、優先股 ICPS、ETF 等)
 */
export async function fetchUdfSymbolMeta(symbolInput) {
  const symbol = resolveUdfSymbol(symbolInput);
  if (!SYMBOL_RE.test(symbol)) return null;
  const now = Date.now();
  const hit = symbolMetaCache.get(symbol);
  if (hit && hit.expiresAt > now) return hit.meta;

  try {
    const url = `https://mobapp.klsescreener.com/v2/trading_view/symbols?symbol=${encodeURIComponent(symbol)}`;
    const resp = await fetch(url, {
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: `https://mobapp.klsescreener.com/v2/charting/chart/${encodeURIComponent(symbol)}`,
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return null;
    const info = await resp.json();
    if (!info || (!info.name && !info.ticker)) return null;
    const isWarrant = /[A-Z]{1,3}$/.test(symbol) && /^\d{4}[A-Z0-9]{1,4}$/.test(symbol);
    const meta = {
      stockCode: symbol,
      stockName: info.name || symbol,
      companyName: info.description || info.name || symbol,
      sector: isWarrant ? "Structured / Company Warrant" : info.type || "Bursa Malaysia",
      subSector: info.exchange || "KLSE",
      market: isWarrant ? "Warrant / Derivative" : "Main / ACE",
      syariah: 0,
      price: 0,
      volume: 0,
      mcap: 0,
      pe: 0,
      dy: 0,
      roe: 0,
      isUdfFallback: true,
    };
    symbolMetaCache.set(symbol, { expiresAt: now + 15 * 60 * 1000, meta });
    return meta;
  } catch (_) {
    return null;
  }
}

/**
 * 搜尋 KLSE Screener UDF 標的庫 (全馬正股、權證 WC/WA/PA/CA、ICPS、ETF)
 */
export async function searchUdfSymbols(query) {
  const q = String(query || "").trim().toUpperCase();
  if (!q || q.length < 2) return [];
  const now = Date.now();
  const hit = searchCache.get(q);
  if (hit && hit.expiresAt > now) return hit.items;

  try {
    const url = `https://mobapp.klsescreener.com/v2/trading_view/search?query=${encodeURIComponent(q)}&limit=12`;
    const resp = await fetch(url, {
      headers: { "User-Agent": MOBILE_UA, Referer: "https://mobapp.klsescreener.com/v2/charting/chart/5102" },
      signal: AbortSignal.timeout(3500),
    });
    if (!resp.ok) return [];
    const arr = await resp.json();
    if (!Array.isArray(arr)) return [];
    const items = arr
      .filter((it) => it && it.symbol && SYMBOL_RE.test(String(it.symbol).toUpperCase()))
      .map((it) => {
        const code = String(it.symbol).toUpperCase();
        const isWarrant = /^\d{4}[A-Z0-9]{1,4}$/.test(code);
        return {
          stockCode: code,
          stockName: it.full_name ? String(it.full_name).split(":").pop() : it.description || code,
          companyName: it.description || code,
          sector: isWarrant ? "Warrant / ICPS" : it.type || "KLSE",
          market: it.exchange || "KLSE",
          price: Number(it.price || 0),
          mcap: 0,
          source: "UDF",
        };
      });
    searchCache.set(q, { expiresAt: now + 5 * 60 * 1000, items });
    return items;
  } catch (_) {
    return [];
  }
}

/**
 * 在 Edge Worker 端即時計算全部技術指標 (讓多週期 1m~1w 與任意搜尋權證都能直接畫圖 + 回測)
 */
function roundN(v, digits = 4) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export function enrichBarsWithIndicators(rawBars, timeframe = "1d") {
  if (!Array.isArray(rawBars) || rawBars.length === 0) return [];
  const tf = normalizeTimeframe(timeframe);
  const barsPerYear = TF_CONFIG[tf]?.barsPerYear || 245;
  const n = rawBars.length;
  const closes = rawBars.map((b) => Number(b.close));
  const highs = rawBars.map((b) => Number(b.high));
  const lows = rawBars.map((b) => Number(b.low));
  const vols = rawBars.map((b) => Number(b.volume || 0));

  const out = rawBars.map((b) => ({
    ...b,
    date: b.date || b.time,
    time: b.time || b.date,
    open: roundN(Number(b.open), 4),
    high: roundN(Number(b.high), 4),
    low: roundN(Number(b.low), 4),
    close: roundN(Number(b.close), 4),
    volume: Math.round(Number(b.volume || 0)),
  }));

  // Rolling SMA20, SMA50, Bollinger (20,2), Vol SMA20, Vol Ann
  let sum20 = 0;
  let sum50 = 0;
  let volSum20 = 0;
  const k12 = 2 / 13;
  const k26 = 2 / 27;
  const k9 = 2 / 10;
  let ema12 = closes[0];
  let ema26 = closes[0];
  let macdSig = 0;

  let avgGain = 0;
  let avgLoss = 0;
  let gainInitSum = 0;
  let lossInitSum = 0;
  let atr = highs[0] - lows[0];
  let trInitSum = highs[0] - lows[0];

  let sumSq20 = 0;
  let retSum20 = 0;
  let retSqSum20 = 0;
  let retCnt20 = 0;
  const rets = new Array(n).fill(null);

  for (let i = 0; i < n; i++) {
    const c = closes[i];
    const v = vols[i];

    if (i > 0 && closes[i - 1] > 0) {
      const r = (c - closes[i - 1]) / closes[i - 1];
      rets[i] = r;
      out[i].ret1d = roundN(r * 100, 2);
      retSum20 += r;
      retSqSum20 += r * r;
      retCnt20 += 1;
    } else {
      out[i].ret1d = null;
    }
    if (i >= 20 && rets[i - 20] !== null) {
      const oldR = rets[i - 20];
      retSum20 -= oldR;
      retSqSum20 -= oldR * oldR;
      retCnt20 -= 1;
    }

    sum20 += c;
    sumSq20 += c * c;
    volSum20 += v;
    if (i >= 20) {
      const oldC = closes[i - 20];
      sum20 -= oldC;
      sumSq20 -= oldC * oldC;
      volSum20 -= vols[i - 20];
    }
    sum50 += c;
    if (i >= 50) {
      sum50 -= closes[i - 50];
    }

    if (i >= 19) {
      const sma20 = sum20 / 20;
      const var20 = Math.max(0, sumSq20 / 20 - sma20 * sma20);
      const std = Math.sqrt(var20);
      out[i].sma20 = roundN(sma20, 4);
      out[i].bbMid = roundN(sma20, 4);
      out[i].bbUpper = roundN(sma20 + 2 * std, 4);
      out[i].bbLower = roundN(sma20 - 2 * std, 4);
      out[i].volSma20 = Math.round(volSum20 / 20);
    } else {
      out[i].sma20 = null;
      out[i].bbMid = null;
      out[i].bbUpper = null;
      out[i].bbLower = null;
      out[i].volSma20 = null;
    }

    out[i].sma50 = i >= 49 ? roundN(sum50 / 50, 4) : null;

    if (i > 0) {
      ema12 = c * k12 + ema12 * (1 - k12);
      ema26 = c * k26 + ema26 * (1 - k26);
    }
    const macd = ema12 - ema26;
    macdSig = i === 0 ? macd : macd * k9 + macdSig * (1 - k9);
    out[i].ema12 = roundN(ema12, 4);
    out[i].ema26 = roundN(ema26, 4);
    out[i].macd = roundN(macd, 4);
    out[i].macdSignal = roundN(macdSig, 4);
    out[i].macdHist = roundN(macd - macdSig, 4);

    // Wilder RSI14
    if (i > 0) {
      const diff = c - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      if (i <= 14) {
        gainInitSum += gain;
        lossInitSum += loss;
        if (i === 14) {
          avgGain = gainInitSum / 14;
          avgLoss = lossInitSum / 14;
        }
      } else {
        avgGain = (avgGain * 13 + gain) / 14;
        avgLoss = (avgLoss * 13 + loss) / 14;
      }
      if (i >= 14) {
        const rsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
        out[i].rsi14 = roundN(rsi, 2);
      } else {
        out[i].rsi14 = null;
      }
    } else {
      out[i].rsi14 = null;
    }

    // Wilder ATR14
    if (i > 0) {
      const tr = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
      if (i < 14) {
        trInitSum += tr;
        out[i].atr14 = null;
      } else if (i === 14) {
        atr = (trInitSum + tr) / 14;
        out[i].atr14 = roundN(atr, 4);
      } else {
        atr = (atr * 13 + tr) / 14;
        out[i].atr14 = roundN(atr, 4);
      }
    } else {
      out[i].atr14 = null;
    }

    // 20-bar annualized volatility (O(1) sliding variance)
    if (i >= 20 && retCnt20 >= 10) {
      const m = retSum20 / retCnt20;
      const v2 = Math.max(0, (retSqSum20 - retCnt20 * m * m) / (retCnt20 - 1));
      out[i].vol20dAnn = roundN(Math.sqrt(v2) * Math.sqrt(barsPerYear) * 100, 2);
    } else {
      out[i].vol20dAnn = null;
    }
  }

  return out;
}

export function summarizeUdfBars(symbol, bars, meta = null, timeframe = "1d", source = "klsescreener_udf") {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const latest = bars[bars.length - 1];
  const prev = bars.length >= 2 ? bars[bars.length - 2] : latest;
  const closeNow = latest.close || 0;
  const close20 = bars.length >= 21 ? bars[bars.length - 21].close : bars[0].close;
  const changePct20d = close20 ? roundN(((closeNow / close20) - 1) * 100, 2) : 0;
  const trend =
    latest.sma20 && latest.sma50 && closeNow > latest.sma20 && latest.sma20 > latest.sma50
      ? "UPTREND"
      : latest.sma20 && latest.sma50 && closeNow < latest.sma20 && latest.sma20 < latest.sma50
      ? "DOWNTREND"
      : "CONSOLIDATION";

  return {
    symbol,
    stockName: meta?.stockName || symbol,
    companyName: meta?.companyName || meta?.stockName || symbol,
    exchange: meta?.subSector || "KLSE",
    market: meta?.market || "Bursa Malaysia",
    sector: meta?.sector || "KLSE",
    source,
    timeframe: normalizeTimeframe(timeframe),
    asOfDate: latest.date || latest.time,
    close: closeNow,
    prevClose: prev.close,
    changePct1d: latest.ret1d ?? (prev.close ? roundN(((closeNow / prev.close) - 1) * 100, 2) : 0),
    changePct20d,
    volume: latest.volume,
    volRatio: latest.volSma20 ? roundN(latest.volume / latest.volSma20, 2) : 1.0,
    sma20: latest.sma20,
    sma50: latest.sma50,
    rsi14: latest.rsi14,
    macd: latest.macd,
    macdHist: latest.macdHist,
    atr14: latest.atr14,
    vol20dAnn: latest.vol20dAnn,
    trend,
    barCount: bars.length,
  };
}

/**
 * 將 D1/本地日 K 與最新盤中即時 UDF 日 K 無縫融合 (檢查除權息前復權比例避免混接跳空)
 */
export async function mergeLocalWithLiveUdfDaily(localBars, symbol) {
  if (!Array.isArray(localBars) || localBars.length === 0) {
    return { bars: [], liveMerged: false };
  }
  try {
    const tail = await fetchUdfBars(symbol, "1d", 10, 2500);
    if (!tail || tail.length === 0) return { bars: localBars, liveMerged: false };

    const merged = localBars.slice();
    const lastBar = merged[merged.length - 1];
    const lastLocalDate = lastBar.date || lastBar.time;
    let liveMerged = false;

    const overlapBar = tail.find((b) => b.time === lastLocalDate);
    if (overlapBar && lastBar.close > 0) {
      const ratio = Math.abs(overlapBar.close - lastBar.close) / lastBar.close;
      if (ratio > 0.03) {
        return { bars: merged, liveMerged: false };
      }
    }

    for (const uBar of tail) {
      if (uBar.time > lastLocalDate) {
        merged.push({
          time: uBar.time,
          date: uBar.time,
          ts: uBar.ts,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        });
        liveMerged = true;
      } else if (uBar.time === lastLocalDate && uBar.volume !== lastBar.volume) {
        merged[merged.length - 1] = {
          ...lastBar,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        };
        liveMerged = true;
      }
    }

    return {
      bars: liveMerged ? enrichBarsWithIndicators(merged, "1d") : merged,
      liveMerged,
    };
  } catch (_) {
    return { bars: localBars, liveMerged: false };
  }
}

const d1DecodedCache = new Map();

function b64ToUint8(b64) {
  if (typeof Uint8Array.fromBase64 === "function") {
    return Uint8Array.fromBase64(b64);
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/**
 * 解碼 D1 klse_history_20y / klse_history_30m 的 gzip+base64 K 線壓縮包
 * 格式: [["YYYY-MM-DD" | "YYYY-MM-DD HH:mm", open, high, low, close, volume], ...]
 */
export async function decodeGzipOhlcvB64(b64, cacheKey = "") {
  if (!b64 || typeof b64 !== "string") return [];
  const now = Date.now();
  if (cacheKey) {
    const hit = d1DecodedCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit.rows;
  }

  const bytes = b64ToUint8(b64);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const text = await new Response(stream).text();
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) return [];

  if (cacheKey) {
    if (d1DecodedCache.size >= 18) {
      const oldestKey = d1DecodedCache.keys().next().value;
      if (oldestKey) d1DecodedCache.delete(oldestKey);
    }
    d1DecodedCache.set(cacheKey, { expiresAt: now + 3 * 60 * 1000, rows: parsed });
  }
  return parsed;
}

/**
 * 將原始 tuple K 線切片並轉為標準 OHLCV 物件 (先切片再構建物件，將 Worker CPU 控制在幾毫秒內)
 */
export function materializeTupleBars(rawTuples, limit = 0) {
  if (!Array.isArray(rawTuples) || rawTuples.length === 0) return [];
  const slice = limit > 0 && rawTuples.length > limit
    ? rawTuples.slice(rawTuples.length - limit)
    : rawTuples;
  const out = new Array(slice.length);
  for (let i = 0; i < slice.length; i++) {
    const r = slice[i];
    if (Array.isArray(r)) {
      const t = String(r[0]);
      out[i] = {
        time: t,
        date: t,
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5] || 0),
      };
    } else {
      const t = String(r.time || r.date);
      out[i] = {
        time: t,
        date: t,
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume || 0),
      };
    }
  }
  return out;
}

/**
 * 將最新盤中 UDF 日 K 追加/更新到未富化日 K 陣列（避免二次計算技術指標）
 */
export async function mergeRawDailyWithLiveUdf(rawBars, symbol) {
  if (!Array.isArray(rawBars) || rawBars.length === 0) {
    return { bars: [], liveMerged: false };
  }
  try {
    const tail = await fetchUdfBars(symbol, "1d", 10, 2500);
    if (!tail || tail.length === 0) return { bars: rawBars, liveMerged: false };

    const merged = rawBars.slice();
    const lastBar = merged[merged.length - 1];
    const lastLocalDate = String(lastBar.date || lastBar.time);
    let liveMerged = false;

    const overlapBar = tail.find((b) => b.time === lastLocalDate);
    if (overlapBar && lastBar.close > 0) {
      const ratio = Math.abs(overlapBar.close - lastBar.close) / lastBar.close;
      if (ratio > 0.03) {
        return { bars: merged, liveMerged: false };
      }
    }

    for (const uBar of tail) {
      if (uBar.time > lastLocalDate) {
        merged.push({
          time: uBar.time,
          date: uBar.time,
          ts: uBar.ts,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        });
        liveMerged = true;
      } else if (uBar.time === lastLocalDate && uBar.volume !== lastBar.volume) {
        merged[merged.length - 1] = {
          ...lastBar,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        };
        liveMerged = true;
      }
    }
    return { bars: merged, liveMerged };
  } catch (_) {
    return { bars: rawBars, liveMerged: false };
  }
}

/**
 * 將最新盤中 UDF 30m K 線追加到 D1 30m 歷史末尾
 */
export async function mergeRaw30mWithLiveUdf(rawBars, symbol) {
  if (!Array.isArray(rawBars) || rawBars.length === 0) {
    return { bars: [], liveMerged: false };
  }
  try {
    const tail = await fetchUdfBars(symbol, "30m", 120, 2500);
    if (!tail || tail.length === 0) return { bars: rawBars, liveMerged: false };

    const merged = rawBars.slice();
    const lastBar = merged[merged.length - 1];
    const lastLocalTime = String(lastBar.time || lastBar.date);
    let liveMerged = false;

    for (const uBar of tail) {
      if (uBar.time > lastLocalTime) {
        merged.push({
          time: uBar.time,
          date: uBar.time,
          ts: uBar.ts,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        });
        liveMerged = true;
      } else if (uBar.time === lastLocalTime && uBar.volume !== lastBar.volume) {
        merged[merged.length - 1] = {
          ...lastBar,
          open: uBar.open,
          high: uBar.high,
          low: uBar.low,
          close: uBar.close,
          volume: uBar.volume,
        };
        liveMerged = true;
      }
    }
    return { bars: merged, liveMerged };
  } catch (_) {
    return { bars: rawBars, liveMerged: false };
  }
}

