import { runBacktest, STRATEGIES } from "./backtest.js";
import {
  enrichBarsWithIndicators,
  fetchUdfBars,
  fetchUdfSymbolMeta,
  mergeLocalWithLiveUdfDaily,
  normalizeTimeframe,
  searchUdfSymbols,
  summarizeUdfBars,
  SYMBOL_RE,
  TF_CONFIG,
} from "./klse_udf.js";
import { SEED_LATEST, SEED_TICKERS } from "./seed_data.js";
import {
  fetchCorporateActions,
  fetchSmartMoneyAgg,
  fetchStockFundamentalBundle,
} from "./tradewizard.js";
import { renderDashboardHtml } from "./ui.js";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

function isKlseCode(symbol) {
  return /^\d{4}[A-Z0-9]{0,4}$/.test(symbol) || symbol === "FBMKLCI";
}

async function readLatest(env) {
  if (env && env.DB && typeof env.DB.prepare === "function") {
    const row = await env.DB.prepare(
      "SELECT payload_json FROM market_snapshots WHERE id = ?"
    )
      .bind("latest")
      .first();
    if (row && row.payload_json) {
      return { data: JSON.parse(row.payload_json), storageSource: "cloudflare_d1" };
    }
  }

  if (env && env.STOCK_BUCKET && typeof env.STOCK_BUCKET.get === "function") {
    const obj = await env.STOCK_BUCKET.get("latest.json");
    if (obj) {
      return { data: await obj.json(), storageSource: "cloudflare_r2" };
    }
  }

  if (env && env.DATA_BASE_URL) {
    const base = String(env.DATA_BASE_URL).replace(/\/+$/, "");
    const res = await fetch(`${base}/latest.json`, { cf: { cacheTtl: 120 } });
    if (res.ok) {
      return { data: await res.json(), storageSource: "remote_s3_url" };
    }
  }

  return { data: SEED_LATEST, storageSource: "bundled_seed" };
}

async function readStoredTicker(symbol, env) {
  const sym = symbol.toUpperCase();

  if (env && env.DB && typeof env.DB.prepare === "function") {
    const row = await env.DB.prepare(
      "SELECT symbol, updated_at, summary_json, bars_json FROM ticker_series WHERE symbol = ?"
    )
      .bind(sym)
      .first();
    if (row && row.bars_json) {
      return {
        data: {
          symbol: row.symbol,
          updatedAt: row.updated_at,
          summary: JSON.parse(row.summary_json),
          bars: JSON.parse(row.bars_json),
        },
        storageSource: "cloudflare_d1",
      };
    }
  }

  if (env && env.STOCK_BUCKET && typeof env.STOCK_BUCKET.get === "function") {
    const obj = await env.STOCK_BUCKET.get(`tickers/${sym}.json`);
    if (obj) {
      return { data: await obj.json(), storageSource: "cloudflare_r2" };
    }
  }

  if (env && env.DATA_BASE_URL) {
    const base = String(env.DATA_BASE_URL).replace(/\/+$/, "");
    const res = await fetch(`${base}/tickers/${sym}.json`, { cf: { cacheTtl: 120 } });
    if (res.ok) {
      return { data: await res.json(), storageSource: "remote_s3_url" };
    }
  }

  return { data: SEED_TICKERS[sym] || null, storageSource: "bundled_seed" };
}

async function readTickerForTimeframe(symbolInput, tfInput = "1d", env = {}, countback = 500, mergeLive = true) {
  const sym = String(symbolInput || "").trim().toUpperCase();
  const tf = normalizeTimeframe(tfInput);

  const stored = await readStoredTicker(sym, env);
  if (tf === "1d" && stored.data && Array.isArray(stored.data.bars)) {
    let bars = stored.data.bars;
    let summary = stored.data.summary;
    let liveMerged = false;

    if (mergeLive && isKlseCode(sym) && summary?.source !== "d1_test") {
      const merged = await mergeLocalWithLiveUdfDaily(bars, sym);
      if (merged.liveMerged && merged.bars.length > 0) {
        bars = merged.bars;
        liveMerged = true;
        summary = summarizeUdfBars(
          sym,
          bars,
          {
            stockName: summary?.stockName || sym,
            companyName: summary?.companyName || sym,
            subSector: summary?.exchange || "KLSE",
          },
          "1d",
          `${summary?.source || "cloudflare_d1"}+live_udf`
        );
      }
    }

    return {
      data: {
        ...stored.data,
        timeframe: "1d",
        liveMerged,
        summary,
        bars,
      },
      storageSource: liveMerged ? `${stored.storageSource}+klse_udf` : stored.storageSource,
    };
  }

  if (!SYMBOL_RE.test(sym)) {
    return { data: null, storageSource: stored.storageSource };
  }

  // Live KLSE Screener UDF fallback for non-1d timeframes (1m..4h, 1w) or searched stocks/warrants
  const [rawBars, meta] = await Promise.all([
    fetchUdfBars(sym, tf, countback),
    fetchUdfSymbolMeta(sym),
  ]);
  if (!rawBars || rawBars.length === 0) {
    return { data: null, storageSource: "klse_udf" };
  }

  const bars = enrichBarsWithIndicators(rawBars, tf);
  const summary = summarizeUdfBars(sym, bars, meta, tf, "klsescreener_udf");
  return {
    data: {
      symbol: sym,
      timeframe: tf,
      updatedAt: new Date().toISOString(),
      meta,
      summary,
      bars,
    },
    storageSource: "klse_udf",
  };
}

async function screenTickers(url, env) {
  const maxRsi = url.searchParams.has("maxRsi")
    ? Number(url.searchParams.get("maxRsi"))
    : 100;
  const trend = (url.searchParams.get("trend") || "").toUpperCase();

  if (env && env.DB && typeof env.DB.prepare === "function") {
    const conditions = ["rsi14 <= ?"];
    const params = [Number.isFinite(maxRsi) ? maxRsi : 100];
    if (trend && ["UPTREND", "DOWNTREND", "CONSOLIDATION"].includes(trend)) {
      conditions.push("trend = ?");
      params.push(trend);
    }
    const sql = `SELECT symbol, as_of_date, close, change_pct_1d, change_pct_20d, rsi14, macd_hist, trend, summary_json
                 FROM ticker_series
                 WHERE ${conditions.join(" AND ")}
                 ORDER BY rsi14 ASC`;
    const res = await env.DB.prepare(sql).bind(...params).all();
    const results = (res?.results || []).map((r) => {
      let stockName = r.symbol;
      try {
        stockName = JSON.parse(r.summary_json || "{}")?.stockName || r.symbol;
      } catch (_) {}
      return {
        symbol: r.symbol,
        stockName,
        as_of_date: r.as_of_date,
        close: r.close,
        change_pct_1d: r.change_pct_1d,
        change_pct_20d: r.change_pct_20d,
        rsi14: r.rsi14,
        macd_hist: r.macd_hist,
        trend: r.trend,
      };
    });
    return {
      storageSource: "cloudflare_d1",
      results,
    };
  }

  const { data, storageSource } = await readLatest(env);
  const rows = (data?.summaries || []).filter((s) => {
    if ((s.rsi14 ?? 50) > (Number.isFinite(maxRsi) ? maxRsi : 100)) return false;
    if (trend && s.trend !== trend) return false;
    return true;
  });
  return { storageSource, results: rows };
}

async function saveBacktestRun(env, symbol, result) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    return null;
  }
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO backtest_runs (created_at, symbol, strategy, params_json, metrics_json)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(
      now,
      symbol,
      result.params.strategy,
      JSON.stringify(result.params),
      JSON.stringify(result.metrics)
    )
    .run();
  return now;
}

async function listBacktestRuns(env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    return { storageSource: "unavailable_without_d1", runs: [] };
  }
  const res = await env.DB.prepare(
    `SELECT id, created_at, symbol, strategy, params_json, metrics_json
     FROM backtest_runs
     ORDER BY id DESC
     LIMIT 15`
  ).all();
  const runs = (res?.results || []).map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    symbol: r.symbol,
    strategy: r.strategy,
    params: JSON.parse(r.params_json),
    metrics: JSON.parse(r.metrics_json),
  }));
  return { storageSource: "cloudflare_d1", runs };
}

export async function handleRequest(request, env = {}) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/") {
    return new Response(renderDashboardHtml(), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (request.method === "GET" && path === "/api/health") {
    const { data, storageSource } = await readLatest(env);
    return jsonResponse({
      ok: true,
      storageSource,
      updatedAt: data?.updatedAt || null,
      symbols: data?.symbols || [],
      strategies: STRATEGIES,
      timeframes: TF_CONFIG,
    });
  }

  if (request.method === "GET" && path === "/api/latest") {
    const { data, storageSource } = await readLatest(env);
    if (!data) return jsonResponse({ error: "No latest snapshot found" }, 404);
    return jsonResponse({ ...data, storageSource });
  }

  if (request.method === "GET" && path === "/api/klse/search") {
    const q = url.searchParams.get("q") || url.searchParams.get("query") || "";
    const items = await searchUdfSymbols(q);
    return jsonResponse({ query: q, count: items.length, results: items });
  }

  if (request.method === "GET" && path === "/api/klse/symbol") {
    const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
    const meta = await fetchUdfSymbolMeta(symbol);
    if (!meta) return jsonResponse({ error: `Symbol not found: ${symbol}` }, 404);
    return jsonResponse({ symbol, meta });
  }

  if (request.method === "GET" && path === "/api/klse/history") {
    const symbol = (url.searchParams.get("symbol") || "1155").trim().toUpperCase();
    const tf = normalizeTimeframe(url.searchParams.get("tf") || url.searchParams.get("resolution") || "1d");
    const countback = Math.min(2500, Math.max(60, Number(url.searchParams.get("countback") || 500)));
    try {
      const [rawBars, meta] = await Promise.all([
        fetchUdfBars(symbol, tf, countback),
        fetchUdfSymbolMeta(symbol),
      ]);
      if (!rawBars || rawBars.length === 0) {
        return jsonResponse({ error: `No UDF history found for ${symbol} (${tf})` }, 404);
      }
      const bars = enrichBarsWithIndicators(rawBars, tf);
      const summary = summarizeUdfBars(symbol, bars, meta, tf, "klsescreener_udf");
      return jsonResponse({
        symbol,
        timeframe: tf,
        label: TF_CONFIG[tf]?.label || tf,
        storageSource: "klse_udf",
        meta,
        summary,
        bars,
      });
    } catch (err) {
      return jsonResponse({ error: err.message || "UDF fetch failed" }, 400);
    }
  }

  if (request.method === "GET" && path.startsWith("/api/klse/micro/")) {
    const symbol = decodeURIComponent(path.slice("/api/klse/micro/".length)).trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      return jsonResponse({ error: `Invalid symbol: ${symbol}` }, 400);
    }
    const priceHint = Number(url.searchParams.get("price") || 0);
    const bundle = await fetchStockFundamentalBundle(symbol, Number.isFinite(priceHint) ? priceHint : 0);
    return jsonResponse(bundle);
  }

  if (request.method === "GET" && path.startsWith("/api/klse/smart-money/")) {
    const symbol = decodeURIComponent(path.slice("/api/klse/smart-money/".length)).trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      return jsonResponse({ error: `Invalid symbol: ${symbol}` }, 400);
    }
    const priceHint = Number(url.searchParams.get("price") || 0);
    const agg = await fetchSmartMoneyAgg(symbol, Number.isFinite(priceHint) ? priceHint : 0);
    if (!agg) return jsonResponse({ error: `Smart money unavailable: ${symbol}` }, 502);
    return jsonResponse(agg);
  }

  if (request.method === "GET" && path.startsWith("/api/klse/actions/")) {
    const symbol = decodeURIComponent(path.slice("/api/klse/actions/".length)).trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      return jsonResponse({ error: `Invalid symbol: ${symbol}` }, 400);
    }
    const actions = await fetchCorporateActions(symbol);
    return jsonResponse({ symbol, actions });
  }

  if (request.method === "GET" && path.startsWith("/api/ticker/")) {
    const symbol = decodeURIComponent(path.slice("/api/ticker/".length)).toUpperCase();
    const tf = normalizeTimeframe(url.searchParams.get("tf") || "1d");
    const countback = Math.min(2500, Math.max(60, Number(url.searchParams.get("countback") || 500)));
    const mergeLive = url.searchParams.get("live") !== "0";
    try {
      const { data, storageSource } = await readTickerForTimeframe(
        symbol,
        tf,
        env,
        countback,
        mergeLive
      );
      if (!data) return jsonResponse({ error: `Unknown ticker: ${symbol}` }, 404);
      return jsonResponse({ ...data, storageSource });
    } catch (err) {
      return jsonResponse({ error: err.message || "Invalid ticker request" }, 400);
    }
  }

  if (request.method === "GET" && path === "/api/screener") {
    const screener = await screenTickers(url, env);
    return jsonResponse(screener);
  }

  if (request.method === "GET" && path === "/api/backtests") {
    const history = await listBacktestRuns(env);
    return jsonResponse(history);
  }

  if (request.method === "POST" && path === "/api/backtest") {
    try {
      const body = await request.json();
      const symbol = String(body.symbol || "1155").trim().toUpperCase();
      const tf = normalizeTimeframe(body.tf || body.timeframe || "1d");
      const countback = Math.min(2500, Math.max(120, Number(body.countback || 500)));
      const { data, storageSource } = await readTickerForTimeframe(
        symbol,
        tf,
        env,
        countback,
        body.live !== false
      );
      if (!data || !Array.isArray(data.bars)) {
        return jsonResponse({ error: `Ticker data not found: ${symbol}` }, 404);
      }
      const barsPerYear = TF_CONFIG[tf]?.barsPerYear || 245;
      const result = runBacktest(data.bars, { ...body, tf, barsPerYear });
      let savedAt = null;
      if (body.save === true) {
        savedAt = await saveBacktestRun(env, symbol, result);
      }
      return jsonResponse({ symbol, timeframe: tf, storageSource, savedAt, ...result });
    } catch (err) {
      return jsonResponse({ error: err.message || "Invalid backtest request" }, 400);
    }
  }

  return jsonResponse({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
