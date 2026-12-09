/**
 * TradeWizard 免 Token 馬股微觀數據與基本面服務 (Zero-Auth, Zero-Dependency · Cloudflare Worker ESM)
 *
 * 100% 免 Token / 免 Cookie 永久直連接口:
 * 1. /v1/ticker.trades.agg                 -> 分價成交量與機構特大單 (buyXL / buyXXL / sellXL / sellXXL) + L2 主力防偽鑑別
 * 2. /api/v1/tvCharts/history              -> 隱藏私有流 <shortName>||buy_sell_volume (真實逐筆主動買盤/賣盤歷史序列)
 * 3. /api/v1/corporate-actions/:id         -> 馬交所官方合股 (Share Consolidation) / 除息 / 紅股事件
 * 4. /v1/ticker.ai.qualitative.get         -> 個股 AI 基本面 SWOT、護城河 (USP)、匯率敏感度
 * 5. /v1/features.fundamentals.reports.get -> 近 8 季損益表 (IS) 財務數據
 */

const TW_HEADERS = {
  origin: "https://www.thetradewizard.com",
  referer: "https://www.thetradewizard.com/",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

const aggCache = new Map();
const bsvCache = new Map();
const qualCache = new Map();
const caCache = new Map();
const finCache = new Map();
const profileCache = new Map();
const shareholdersCache = new Map();
let tickerToShortNameMap = null;
let lastCatalogFetch = 0;

/**
 * 獲取代碼 -> TradeWizard shortName 映射 (例如 '1155' -> 'MAYBANK')
 */
export async function resolveShortName(codeInput) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  if (!tickerToShortNameMap || now - lastCatalogFetch > 6 * 3600 * 1000) {
    try {
      const r = await fetch("https://s1.thetradewizard.com/api/v1/tickers/profile/full", {
        headers: TW_HEADERS,
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const j = await r.json();
        const m = new Map();
        for (const it of j.data || []) {
          if (it && it.ticker && it.shortName) {
            m.set(String(it.ticker).toUpperCase(), String(it.shortName).toUpperCase());
          }
        }
        if (m.size > 500) {
          tickerToShortNameMap = m;
          lastCatalogFetch = now;
        }
      }
    } catch (_) {}
  }
  return (tickerToShortNameMap && tickerToShortNameMap.get(code)) || code;
}

/**
 * 純計算函式：對分價 L2 成交明細執行機構特大單匯總與主力真偽鑑別 (方便 Worker 與單元測試複用)
 */
export function analyzeSmartMoneyRows(codeInput, rows, currentPriceHint = 0) {
  const code = String(codeInput || "").trim().toUpperCase();
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      code,
      hasL2: false,
      rows: [],
      smartBuyShares: 0,
      smartSellShares: 0,
      smartBuyRm: 0,
      smartSellRm: 0,
      smartNetRm: 0,
      activeBuyRatio: 50,
      buyCountXl: 0,
      sellCountXl: 0,
      churn: 0,
      isDumpTrap: false,
      isWashTrading: false,
      isPureBuy: false,
      isZeroBanker: true,
      status: "未知/無L2數據",
    };
  }

  let smartBuyShares = 0;
  let smartSellShares = 0;
  let smartBuyRm = 0;
  let smartSellRm = 0;
  let totalBuyVol = 0;
  let totalVol = 0;
  let buyCountXl = 0;
  let sellCountXl = 0;

  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  const sortedRows = rows
    .filter((x) => x && Number.isFinite(Number(x.price)) && Number(x.price) > 0)
    .map((x) => {
      const px = num(x.price);
      const bXl = num(x.buyXL) + num(x.buyXXL);
      const sXl = num(x.sellXL) + num(x.sellXXL);
      const bTot = num(x.buyCumulativeVol ?? x.buy);
      const cTot = num(x.cumulativeVol ?? bTot + num(x.sell));
      smartBuyShares += bXl;
      smartSellShares += sXl;
      smartBuyRm += bXl * px;
      smartSellRm += sXl * px;
      totalBuyVol += bTot;
      totalVol += cTot;
      buyCountXl += num(x.buyCountXL) + num(x.buyCountXXL);
      sellCountXl += num(x.sellCountXL) + num(x.sellCountXXL);
      return {
        price: px,
        totalVol: cTot,
        buyVol: bTot,
        sellVol: Math.max(0, cTot - bTot),
        buyXL: num(x.buyXL),
        buyXXL: num(x.buyXXL),
        sellXL: num(x.sellXL),
        sellXXL: num(x.sellXXL),
        netSmartShares: bXl - sXl,
      };
    })
    .sort((a, b) => b.price - a.price);

  const refPrice = currentPriceHint > 0 ? currentPriceHint : sortedRows[0]?.price || 0;
  const smartNetRm = smartBuyRm - smartSellRm;
  const activeBuyRatio =
    totalVol > 0 ? Number(((totalBuyVol / totalVol) * 100).toFixed(1)) : 50.0;
  const totalSmartShares = smartBuyShares + smartSellShares;
  const churn =
    totalSmartShares > 0
      ? Math.min(smartBuyShares, smartSellShares) / totalSmartShares
      : 0;

  let isDumpTrap = false;
  let isWashTrading = false;
  let isPureBuy = false;
  let isZeroBanker = false;
  let status = "未知/無L2數據";

  if (smartNetRm < -200000) {
    isDumpTrap = true;
    status = `🚨 惡性出貨 (淨砸 RM ${(Math.abs(smartNetRm) / 10000).toFixed(1)}萬)`;
  } else if (smartBuyShares === 0 && smartSellShares === 0) {
    isZeroBanker = true;
    status = "💤 零主力 (純散戶自嗨)";
  } else if (smartBuyShares > 0 && smartSellShares === 0) {
    isPureBuy = true;
    status = `💎 零大拋單淨搶籌 (+RM ${(smartNetRm / 10000).toFixed(1)}萬)`;
  } else if (smartBuyShares > 0 && smartSellShares > 0) {
    if (churn >= 0.4 && Math.abs(smartNetRm) < totalSmartShares * refPrice * 0.15) {
      isWashTrading = true;
      status = `⚠️ 左手倒右手嫌疑 (對倒率 ${(churn * 100).toFixed(0)}%)`;
    } else if (smartNetRm > 0) {
      status = `✅ 主力真金流入 (+RM ${(smartNetRm / 10000).toFixed(1)}萬)`;
    } else {
      status = `🔻 主力微弱流出 (-RM ${(Math.abs(smartNetRm) / 10000).toFixed(1)}萬)`;
    }
  }

  return {
    code,
    hasL2: true,
    rows: sortedRows.slice(0, 24),
    smartBuyShares,
    smartSellShares,
    smartBuyRm: Number(smartBuyRm.toFixed(0)),
    smartSellRm: Number(smartSellRm.toFixed(0)),
    smartNetRm: Number(smartNetRm.toFixed(0)),
    activeBuyRatio,
    buyCountXl,
    sellCountXl,
    churn: Number(churn.toFixed(3)),
    isDumpTrap,
    isWashTrading,
    isPureBuy,
    isZeroBanker,
    status,
  };
}

/**
 * 獲取個股分價機構特大單 (buyXL / buyXXL / sellXL / sellXXL) 並執行 Level-2 主力真偽鑑別
 */
export async function fetchSmartMoneyAgg(codeInput, currentPriceHint = 0) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hit = aggCache.get(code);
  if (hit && hit.expiresAt > now) return hit.data;

  const url = `https://s1.thetradewizard.com/v1/ticker.trades.agg?input=${encodeURIComponent(
    JSON.stringify({ ticker: code })
  )}`;
  try {
    const r = await fetch(url, { headers: TW_HEADERS, signal: AbortSignal.timeout(6500) });
    if (!r.ok) return null;
    const j = await r.json();
    const rows = Array.isArray(j?.result?.data) ? j.result.data : [];
    const result = analyzeSmartMoneyRows(code, rows, currentPriceHint);
    aggCache.set(code, {
      expiresAt: now + (rows.length > 0 ? 120_000 : 90_000),
      data: result,
    });
    return result;
  } catch (_) {
    return null;
  }
}

/**
 * 獲取真實歷史內外盤主動買賣流 (<shortName>||buy_sell_volume)
 */
export async function fetchBuySellVolumeStream(codeInput, countback = 220) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hit = bsvCache.get(code);
  if (hit && hit.expiresAt > now) return hit.data;

  try {
    const shortName = await resolveShortName(code);
    const toSec = Math.floor(now / 1000) + 86400;
    const fromSec = toSec - 86400 * 420;
    const url = `https://s1.thetradewizard.com/api/v1/tvCharts/history?symbol=${encodeURIComponent(
      `${shortName}||buy_sell_volume`
    )}&resolution=1D&countback=${countback}&currencyCode=MYR&from=${fromSec}&to=${toSec}`;

    const r = await fetch(url, { headers: TW_HEADERS, signal: AbortSignal.timeout(6500) });
    if (!r.ok) return new Map();
    const j = await r.json();
    const map = new Map();
    if (j && j.s === "ok" && Array.isArray(j.t)) {
      for (let i = 0; i < j.t.length; i++) {
        const dStr = new Date((Number(j.t[i]) + 8 * 3600) * 1000).toISOString().slice(0, 10);
        const buyVol = Math.max(0, Number(j.c?.[i] || 0));
        const totVol = Math.max(0, Number(j.v?.[i] || 0));
        const sellVol = Math.max(0, totVol - buyVol);
        const buyPct = totVol > 0 ? Number(((buyVol / totVol) * 100).toFixed(1)) : 50.0;
        map.set(dStr, { buyVol, sellVol, totVol, buyPct });
      }
    }
    bsvCache.set(code, { expiresAt: now + 300_000, data: map });
    return map;
  } catch (_) {
    return new Map();
  }
}

/**
 * 獲取官方企業行動 (合股 / 拆股 / 股息 / 紅股)
 */
export async function fetchCorporateActions(codeInput) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hit = caCache.get(code);
  if (hit && hit.expiresAt > now) return hit.data;

  try {
    const r = await fetch(
      `https://s1.thetradewizard.com/api/v1/corporate-actions/${encodeURIComponent(code)}`,
      {
        headers: TW_HEADERS,
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!r.ok) return [];
    const j = await r.json();
    const list = Array.isArray(j?.data) ? j.data.slice(0, 30) : [];
    caCache.set(code, { expiresAt: now + 3600_000, data: list });
    return list;
  } catch (_) {
    return [];
  }
}

/**
 * 獲取個股發行總股本與產業檔案 (/v1/ticker.profile.get)
 */
export async function fetchTickerProfile(codeInput) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hit = profileCache.get(code);
  if (hit && hit.expiresAt > now) return hit.data;

  try {
    const r = await fetch(
      `https://s1.thetradewizard.com/v1/ticker.profile.get?input=${encodeURIComponent(
        JSON.stringify({ ticker: code })
      )}`,
      { headers: TW_HEADERS, signal: AbortSignal.timeout(5500) }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const d = j?.result?.data || null;
    profileCache.set(code, { expiresAt: now + 6 * 3600_000, data: d });
    return d;
  } catch (_) {
    return null;
  }
}

/**
 * 獲取前大股東 / 內部人 / 機構名單 (/v1/ticker.shareholders.get)
 */
export async function fetchShareholders(codeInput) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hit = shareholdersCache.get(code);
  if (hit && hit.expiresAt > now) return hit.data;

  try {
    const r = await fetch(
      `https://s1.thetradewizard.com/v1/ticker.shareholders.get?input=${encodeURIComponent(
        JSON.stringify({ ticker: code })
      )}`,
      { headers: TW_HEADERS, signal: AbortSignal.timeout(5500) }
    );
    if (!r.ok) return [];
    const j = await r.json();
    const list = Array.isArray(j?.result?.data) ? j.result.data.slice(0, 20) : [];
    shareholdersCache.set(code, { expiresAt: now + 6 * 3600_000, data: list });
    return list;
  } catch (_) {
    return [];
  }
}

const newsCache = new Map();

export async function fetchPickastockNews(codeInput, shortName = "") {
  const code = String(codeInput || "").trim().toUpperCase();
  const sName = String(shortName || "").trim().toUpperCase();
  if (!code || !/^[A-Z0-9]{2,10}$/.test(code)) return [];
  const hit = newsCache.get(code);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.data;

  const hdrs = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "application/json",
  };
  let items = [];
  try {
    const url = `https://p1.pickastock.info/api/News?symbol=${encodeURIComponent(
      code
    )}&chineseNews=true&englishNews=true&malayNews=false&rows=5`;
    const r = await fetch(url, { headers: hdrs, signal: AbortSignal.timeout(3500) });
    if (r.ok) {
      const j = await r.json();
      const rawItems = Array.isArray(j?.items) ? j.items : [];
      items = rawItems
        .slice(0, 6)
        .map((it) => ({
          lang: Number(it.Language) === 1 ? "中文" : "EN",
          title: String(it.Title || "").trim(),
          date: String(it.NewsDate || "").trim(),
          source: String(it.AuthorName || "Pickastock").trim(),
          url: String(it.SourceUrl || "").trim(),
        }))
        .filter((x) => x.title);
    }
  } catch {}

  if (!items.length && sName) {
    try {
      const edgeUrl = `https://webapi.theedgemalaysia.com/stocks/relatedNews?stockName=${encodeURIComponent(sName)}`;
      const r2 = await fetch(edgeUrl, { headers: hdrs, signal: AbortSignal.timeout(3500) });
      if (r2.ok) {
        const j2 = await r2.json();
        items = (Array.isArray(j2?.results) ? j2.results : [])
          .slice(0, 5)
          .map((it) => ({
            lang: "EN",
            title: String(it.title || "").trim(),
            date: it.publishDate ? new Date(Number(it.publishDate)).toISOString().slice(0, 10) : "",
            source: "The Edge",
            url: String(it.alias || "").trim(),
          }))
          .filter((x) => x.title);
      }
    } catch {}
  }

  if (items.length) {
    newsCache.set(code, { expiresAt: now + 30 * 60_000, data: items });
  }
  return items;
}

/**
 * 獲取個股免費 AI 定性基本面 SWOT、近 8 季損益財報及股東籌碼結構
 */
export async function fetchStockFundamentalBundle(codeInput, currentPriceHint = 0) {
  const code = String(codeInput || "").trim().toUpperCase();
  const now = Date.now();
  const hitQ = qualCache.get(code);
  const hitF = finCache.get(code);

  const [agg, bsvMap, actions, profile, shareholders, qual, quarters, news] = await Promise.all([
    fetchSmartMoneyAgg(code, currentPriceHint),
    fetchBuySellVolumeStream(code, 90),
    fetchCorporateActions(code),
    fetchTickerProfile(code),
    fetchShareholders(code),
    hitQ && hitQ.expiresAt > now
      ? Promise.resolve(hitQ.data)
      : fetch(
          `https://s1.thetradewizard.com/v1/ticker.ai.qualitative.get?input=${encodeURIComponent(
            JSON.stringify({ ticker: code })
          )}`,
          {
            headers: TW_HEADERS,
            signal: AbortSignal.timeout(6500),
          }
        )
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => {
            const q = j?.result?.data?.aiQualitative || null;
            qualCache.set(code, { expiresAt: now + 6 * 3600_000, data: q });
            return q;
          })
          .catch(() => null),
    hitF && hitF.expiresAt > now
      ? Promise.resolve(hitF.data)
      : fetch(
          `https://s1.thetradewizard.com/v1/features.fundamentals.reports.get?input=${encodeURIComponent(
            JSON.stringify({ ticker: code, version: "v2", interval: "quarter", report: "IS" })
          )}`,
          {
            headers: TW_HEADERS,
            signal: AbortSignal.timeout(6500),
          }
        )
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => {
            const arr = Array.isArray(j?.result?.data) ? j.result.data.slice(0, 8) : [];
            finCache.set(code, { expiresAt: now + 6 * 3600_000, data: arr });
            return arr;
          })
          .catch(() => []),
    fetchPickastockNews(code),
  ]);

  const buySellStream = Array.from(bsvMap.entries())
    .map(([date, v]) => ({ date, ...v }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-60);

  return {
    code,
    smartMoney: agg,
    buySellStream,
    corporateActions: actions,
    profile,
    shareholders,
    aiQualitative: qual,
    quarterlyIncome: quarters,
    news,
  };
}
