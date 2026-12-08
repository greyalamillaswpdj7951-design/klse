import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runBacktest } from "../src/backtest.js";
import { handleRequest } from "../src/index.js";
import {
  aggregateDailyToWeekly,
  enrichBarsWithIndicators,
  normalizeTimeframe,
} from "../src/klse_udf.js";
import { analyzeSmartMoneyRows } from "../src/tradewizard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = fs.readFileSync(path.resolve(__dirname, "..", "schema.sql"), "utf8");

function makeSyntheticBars(count = 120) {
  const bars = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i / 8) * 2.2 + 0.35;
    price = Math.max(20, price + wave);
    const day = String((i % 28) + 1).padStart(2, "0");
    const month = String(Math.floor(i / 28) + 1).padStart(2, "0");
    bars.push({
      date: `2026-${month}-${day}`,
      open: Number((price - 0.5).toFixed(2)),
      high: Number((price + 1.5).toFixed(2)),
      low: Number((price - 1.5).toFixed(2)),
      close: Number(price.toFixed(2)),
      volume: 1000000,
      rsi14: 50 - Math.sin(i / 6) * 28,
      macdHist: Math.sin(i / 7),
      bbLower: price - 3,
      bbMid: price,
      bbUpper: price + 3,
    });
  }
  return bars;
}

function makeInMemoryD1(bars) {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);

  const latest = {
    updatedAt: "2026-12-08T00:00:00Z",
    snapshotHash: "hash1",
    symbols: ["TEST"],
    summaries: [{ symbol: "TEST", close: 120, changePct1d: 1.2, rsi14: 38.5, trend: "UPTREND" }],
    agentBrief: { market_regime: "RISK_ON", headline_zh: "ok", summary_zh: "ok", watchlist_notes: [] },
  };
  db.prepare(
    "INSERT INTO market_snapshots (id, updated_at, snapshot_hash, market_regime, payload_json) VALUES (?, ?, ?, ?, ?)"
  ).run("latest", latest.updatedAt, "hash1", "RISK_ON", JSON.stringify(latest));

  const summary = { symbol: "TEST", source: "d1_test", close: 120, rsi14: 38.5, trend: "UPTREND" };
  db.prepare(
    `INSERT INTO ticker_series (
      symbol, updated_at, as_of_date, source, close, change_pct_1d, change_pct_20d, rsi14, macd_hist, trend, summary_json, bars_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "TEST",
    latest.updatedAt,
    "2026-12-07",
    "d1_test",
    120,
    1.2,
    4.5,
    38.5,
    0.42,
    "UPTREND",
    JSON.stringify(summary),
    JSON.stringify(bars)
  );

  return {
    prepare(sql) {
      let bound = [];
      const api = {
        bind(...args) {
          bound = args;
          return api;
        },
        async first() {
          return db.prepare(sql).get(...bound) ?? null;
        },
        async all() {
          return { success: true, results: db.prepare(sql).all(...bound) };
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return api;
    },
  };
}

test("runBacktest executes SMA crossover and computes valid metrics", () => {
  const bars = makeSyntheticBars(140);
  const res = runBacktest(bars, {
    strategy: "sma_cross",
    initialCapital: 10000,
    fastPeriod: 5,
    slowPeriod: 15,
    commissionBps: 5,
    slippageBps: 5,
  });
  assert.equal(res.equityCurve.length, 140);
  assert.ok(res.metrics.finalEquity > 0);
  assert.ok(res.metrics.tradeCount >= 1);
  assert.ok(res.metrics.maxDrawdownPct >= 0);
});

test("runBacktest supports RSI reversion, stop-loss, and sub-RM1 warrant precision", () => {
  const warrantBars = makeSyntheticBars(120).map((b, i) => ({
    ...b,
    open: Number((0.12 + Math.sin(i / 6) * 0.03).toFixed(4)),
    high: Number((0.13 + Math.sin(i / 6) * 0.03).toFixed(4)),
    low: Number((0.11 + Math.sin(i / 6) * 0.03).toFixed(4)),
    close: Number((0.125 + Math.sin(i / 6) * 0.03).toFixed(4)),
  }));
  const res = runBacktest(warrantBars, {
    strategy: "rsi_reversion",
    tf: "1w",
    barsPerYear: 52,
    rsiOversold: 32,
    rsiOverbought: 68,
    stopLossPct: 4,
  });
  assert.equal(res.params.strategy, "rsi_reversion");
  assert.equal(res.params.timeframe, "1w");
  assert.equal(res.params.barsPerYear, 52);
  assert.ok(res.metrics.tradeCount >= 1);
  assert.ok(res.trades[0].entryPrice < 1);
});

test("KLSE UDF helpers normalize timeframes, aggregate ISO weeks, and enrich indicators", () => {
  assert.equal(normalizeTimeframe("W"), "1w");
  assert.equal(normalizeTimeframe("60"), "1h");
  assert.equal(normalizeTimeframe("day"), "1d");

  const daily = [
    { time: "2026-11-30", open: 10.0, high: 10.2, low: 9.9, close: 10.1, volume: 1000 },
    { time: "2026-12-01", open: 10.1, high: 10.5, low: 10.0, close: 10.4, volume: 2000 },
    { time: "2026-12-04", open: 10.4, high: 10.45, low: 9.8, close: 10.35, volume: 1500 },
    { time: "2026-12-07", open: 10.35, high: 10.6, low: 10.3, close: 10.55, volume: 3000 },
  ];
  const weekly = aggregateDailyToWeekly(daily);
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].time, "2026-12-04");
  assert.equal(weekly[0].open, 10.0);
  assert.equal(weekly[0].high, 10.5);
  assert.equal(weekly[0].low, 9.8);
  assert.equal(weekly[0].close, 10.35);
  assert.equal(weekly[0].volume, 4500);
  assert.equal(weekly[1].time, "2026-12-07");

  const enriched = enrichBarsWithIndicators(makeSyntheticBars(60), "1h");
  assert.equal(enriched.length, 60);
  assert.ok(typeof enriched[59].sma50 === "number");
  assert.ok(typeof enriched[59].rsi14 === "number");
  assert.ok(typeof enriched[59].macdHist === "number");
});

test("TradeWizard L2 smart money detector identifies pure buy, dump trap, wash trading, and zero banker", () => {
  const dump = analyzeSmartMoneyRows("1155", [
    { price: 10.12, cumulativeVol: 500000, buyCumulativeVol: 120000, buyXL: 5000, buyXXL: 0, sellXL: 30000, sellXXL: 20000, buyCountXL: 1, sellCountXL: 2, sellCountXXL: 1 },
  ]);
  assert.equal(dump.isDumpTrap, true);
  assert.ok(dump.smartNetRm < -200000);

  const wash = analyzeSmartMoneyRows("5102", [
    { price: 1.80, cumulativeVol: 200000, buyCumulativeVol: 100000, buyXL: 40000, buyXXL: 0, sellXL: 38000, sellXXL: 0, buyCountXL: 2, sellCountXL: 2 },
  ], 1.80);
  assert.equal(wash.isWashTrading, true);
  assert.ok(wash.churn >= 0.4);

  const pure = analyzeSmartMoneyRows("0166", [
    { price: 2.24, cumulativeVol: 150000, buyCumulativeVol: 110000, buyXL: 25000, buyXXL: 0, sellXL: 0, sellXXL: 0, buyCountXL: 2, sellCountXL: 0 },
  ]);
  assert.equal(pure.isPureBuy, true);
  assert.ok(pure.smartNetRm > 0);
});

test("Worker handleRequest reads from Cloudflare D1, filters screener, and saves backtests", async () => {
  const bars = makeSyntheticBars(100);
  const env = { DB: makeInMemoryD1(bars) };

  const uiRes = await handleRequest(new Request("https://example.com/"), env);
  assert.equal(uiRes.status, 200);
  const html = await uiRes.text();
  assert.ok(html.includes("存档到 D1"));
  assert.ok(html.includes("klseSearchInput"));
  assert.ok(html.includes("twPanel"));

  const latestRes = await handleRequest(new Request("https://example.com/api/latest"), env);
  assert.equal(latestRes.status, 200);
  const latestJson = await latestRes.json();
  assert.equal(latestJson.storageSource, "cloudflare_d1");
  assert.deepEqual(latestJson.symbols, ["TEST"]);

  const scrRes = await handleRequest(
    new Request("https://example.com/api/screener?maxRsi=40&trend=UPTREND"),
    env
  );
  assert.equal(scrRes.status, 200);
  const scrJson = await scrRes.json();
  assert.equal(scrJson.storageSource, "cloudflare_d1");
  assert.equal(scrJson.results.length, 1);
  assert.equal(scrJson.results[0].symbol, "TEST");

  const btRes = await handleRequest(
    new Request("https://example.com/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: "TEST",
        tf: "1d",
        strategy: "macd_momentum",
        initialCapital: 10000,
        save: true,
      }),
    }),
    env
  );
  assert.equal(btRes.status, 200);
  const btJson = await btRes.json();
  assert.equal(btJson.storageSource, "cloudflare_d1");
  assert.ok(btJson.savedAt);
  assert.equal(btJson.equityCurve.length, 100);

  const histRes = await handleRequest(new Request("https://example.com/api/backtests"), env);
  assert.equal(histRes.status, 200);
  const histJson = await histRes.json();
  assert.equal(histJson.runs.length, 1);
  assert.equal(histJson.runs[0].strategy, "macd_momentum");
});
