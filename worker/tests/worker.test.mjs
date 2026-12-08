import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runBacktest } from "../src/backtest.js";
import { handleRequest } from "../src/index.js";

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

test("runBacktest supports RSI reversion and stop-loss", () => {
  const bars = makeSyntheticBars(120);
  const res = runBacktest(bars, {
    strategy: "rsi_reversion",
    rsiOversold: 32,
    rsiOverbought: 68,
    stopLossPct: 4,
  });
  assert.equal(res.params.strategy, "rsi_reversion");
  assert.ok(res.metrics.tradeCount >= 1);
});

test("Worker handleRequest reads from Cloudflare D1, filters screener, and saves backtests", async () => {
  const bars = makeSyntheticBars(100);
  const env = { DB: makeInMemoryD1(bars) };

  const uiRes = await handleRequest(new Request("https://example.com/"), env);
  assert.equal(uiRes.status, 200);
  assert.ok((await uiRes.text()).includes("存档到 D1"));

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
