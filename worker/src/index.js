import { runBacktest, STRATEGIES } from "./backtest.js";
import { SEED_LATEST, SEED_TICKERS } from "./seed_data.js";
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

async function readLatest(env) {
  // 1. Prefer Cloudflare D1 (Cardless Serverless SQLite)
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

  // 2. Optional Cloudflare R2 binding
  if (env && env.STOCK_BUCKET && typeof env.STOCK_BUCKET.get === "function") {
    const obj = await env.STOCK_BUCKET.get("latest.json");
    if (obj) {
      return { data: await obj.json(), storageSource: "cloudflare_r2" };
    }
  }

  // 3. Optional remote S3/R2 public URL
  if (env && env.DATA_BASE_URL) {
    const base = String(env.DATA_BASE_URL).replace(/\/+$/, "");
    const res = await fetch(`${base}/latest.json`, { cf: { cacheTtl: 120 } });
    if (res.ok) {
      return { data: await res.json(), storageSource: "remote_s3_url" };
    }
  }

  return { data: SEED_LATEST, storageSource: "bundled_seed" };
}

async function readTicker(symbol, env) {
  const sym = symbol.toUpperCase();

  // 1. Prefer Cloudflare D1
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

  // 2. Optional R2
  if (env && env.STOCK_BUCKET && typeof env.STOCK_BUCKET.get === "function") {
    const obj = await env.STOCK_BUCKET.get(`tickers/${sym}.json`);
    if (obj) {
      return { data: await obj.json(), storageSource: "cloudflare_r2" };
    }
  }

  // 3. Optional remote URL
  if (env && env.DATA_BASE_URL) {
    const base = String(env.DATA_BASE_URL).replace(/\/+$/, "");
    const res = await fetch(`${base}/tickers/${sym}.json`, { cf: { cacheTtl: 120 } });
    if (res.ok) {
      return { data: await res.json(), storageSource: "remote_s3_url" };
    }
  }

  return { data: SEED_TICKERS[sym] || null, storageSource: "bundled_seed" };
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
    const sql = `SELECT symbol, as_of_date, close, change_pct_1d, change_pct_20d, rsi14, macd_hist, trend
                 FROM ticker_series
                 WHERE ${conditions.join(" AND ")}
                 ORDER BY rsi14 ASC`;
    const res = await env.DB.prepare(sql).bind(...params).all();
    return {
      storageSource: "cloudflare_d1",
      results: res?.results || [],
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
    });
  }

  if (request.method === "GET" && path === "/api/latest") {
    const { data, storageSource } = await readLatest(env);
    if (!data) return jsonResponse({ error: "No latest snapshot found" }, 404);
    return jsonResponse({ ...data, storageSource });
  }

  if (request.method === "GET" && path.startsWith("/api/ticker/")) {
    const symbol = decodeURIComponent(path.slice("/api/ticker/".length)).toUpperCase();
    const { data, storageSource } = await readTicker(symbol, env);
    if (!data) return jsonResponse({ error: `Unknown ticker: ${symbol}` }, 404);
    return jsonResponse({ ...data, storageSource });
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
      const symbol = String(body.symbol || "SPY").toUpperCase();
      const { data, storageSource } = await readTicker(symbol, env);
      if (!data || !Array.isArray(data.bars)) {
        return jsonResponse({ error: `Ticker data not found: ${symbol}` }, 404);
      }
      const result = runBacktest(data.bars, body);
      let savedAt = null;
      if (body.save === true) {
        savedAt = await saveBacktestRun(env, symbol, result);
      }
      return jsonResponse({ symbol, storageSource, savedAt, ...result });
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
