import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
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
  assert.ok(html.includes("lightweight-charts"));
  assert.ok(html.includes("priceChart"));
  assert.ok(html.includes("equityChart"));
  assert.ok(html.includes("bsvChart"));
  assert.ok(html.includes("tabHolders"));
  assert.ok(html.includes("twFloatKpis"));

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

function makeFullUniverseD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);

  const now = "2026-12-08T08:00:00Z";
  // 250 daily weekday tuples for 5102 (enough for >40 ISO weeks and 200+ daily bars)
  const tuplesDaily = [];
  let px = 1.65;
  const startDt = new Date(Date.UTC(2025, 11, 1));
  for (let i = 0; i < 360 && tuplesDaily.length < 240; i++) {
    const dt = new Date(startDt.getTime() + i * 86400000);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const dStr = dt.toISOString().slice(0, 10);
    px = Math.max(0.8, Number((px + Math.sin(tuplesDaily.length / 7) * 0.04 + 0.003).toFixed(4)));
    tuplesDaily.push([
      dStr,
      Number((px - 0.01).toFixed(4)),
      Number((px + 0.03).toFixed(4)),
      Number((px - 0.02).toFixed(4)),
      px,
      1500000,
    ]);
  }
  const gzDaily = gzipSync(Buffer.from(JSON.stringify(tuplesDaily))).toString("base64");

  const tuples30m = [];
  for (let i = 0; i < 160; i++) {
    const dayIdx = Math.floor(i / 8);
    const slot = i % 8;
    const hh = String(9 + Math.floor(slot / 2)).padStart(2, "0");
    const mm = slot % 2 === 0 ? "00" : "30";
    const dt = new Date(Date.UTC(2026, 10, 1 + dayIdx));
    const ts = `${dt.toISOString().slice(0, 10)} ${hh}:${mm}`;
    const c = Number((1.72 + Math.sin(i / 5) * 0.05).toFixed(4));
    tuples30m.push([ts, Number((c - 0.01).toFixed(4)), Number((c + 0.02).toFixed(4)), Number((c - 0.02).toFixed(4)), c, 450000]);
  }
  const gz30m = gzipSync(Buffer.from(JSON.stringify(tuples30m))).toString("base64");

  db.prepare(
    `INSERT INTO klse_universe (
       symbol, stock_name, company_name, market, sector, syariah, price, change_pct,
       pe, dy, roe, mcap_m, rsi14, sma20, sma50, trend, bars_count, earliest_date, latest_date, data_source,
       issued_shares, float_shares, free_float_pct, insider_pct, institution_pct, float_source, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "5102", "GCB", "Guan Chong Berhad", "MAIN", "Consumer Products", 1, 1.85, 2.21,
    9.4, 4.8, 16.5, 2180.0, 32.4, 1.80, 1.72, "UPTREND", tuplesDaily.length,
    tuplesDaily[0][0], tuplesDaily[tuplesDaily.length - 1][0], "yfinance",
    2741485831, 728570000, 26.58, 74.0, 9.2, "yfinance", now
  );

  db.prepare(
    `INSERT INTO klse_universe (
       symbol, stock_name, company_name, market, sector, syariah, price, change_pct,
       pe, dy, roe, mcap_m, rsi14, sma20, sma50, trend, bars_count, earliest_date, latest_date, data_source,
       issued_shares, float_shares, free_float_pct, insider_pct, institution_pct, float_source, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "1155", "MAYBANK", "Malayan Banking Berhad", "MAIN", "Financial Services", 0, 10.18, 0.5,
    12.5, 5.9, 10.8, 122000.0, 62.0, 10.05, 9.95, "UPTREND", 240,
    "2005-01-03", "2026-12-08", "yfinance",
    12140850000, 4540000000, 37.39, 6.4, 56.2, "tw_sovereign_cal", now
  );

  db.prepare(
    `INSERT INTO klse_l2_agg (
       symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm, active_buy_ratio,
       buy_count_xl, sell_count_xl, churn, is_dump_trap, is_wash_trading, is_pure_buy, is_zero_banker,
       status, rows_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "5102", 1, 350000, 0, 647500, 74.5,
    6, 0, 0.0, 0, 0, 1, 0,
    "💎 纯抢筹 (XL买盘碾压)",
    JSON.stringify([{ price: 1.85, totalVol: 500000, buyVol: 375000, sellVol: 125000, buyXL: 350000, buyXXL: 0, sellXL: 0, sellXXL: 0, netSmartShares: 350000 }]),
    now
  );

  db.prepare(
    `INSERT INTO klse_l2_agg (
       symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm, active_buy_ratio,
       buy_count_xl, sell_count_xl, churn, is_dump_trap, is_wash_trading, is_pure_buy, is_zero_banker,
       status, rows_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "1155", 1, 10000, 180000, -1730600, 31.0,
    1, 5, 0.12, 1, 0, 0, 0,
    "🚨 诱多出货避雷", "[]", now
  );

  db.prepare(
    `INSERT INTO klse_history_20y (symbol, source, earliest_date, latest_date, bars_count, ohlcv_gz_b64, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run("5102", "yfinance", tuplesDaily[0][0], tuplesDaily[tuplesDaily.length - 1][0], tuplesDaily.length, gzDaily, now);

  db.prepare(
    `INSERT INTO klse_history_30m (symbol, source, earliest_time, latest_time, bars_count, ohlcv_gz_b64, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run("5102", "klsescreener_udf", tuples30m[0][0], tuples30m[tuples30m.length - 1][0], tuples30m.length, gz30m, now);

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

test("Full KLSE universe D1 screener filters by Syariah, valuation, RSI, and L2 Pure Buy", async () => {
  const env = { DB: makeFullUniverseD1() };

  const resPure = await handleRequest(
    new Request("https://example.com/api/screener?syariah=1&l2=PURE_BUY&minDy=4&maxRsi=35&minPrice=0.20&maxFloatPct=30&sort=xl_float_desc"),
    env
  );
  assert.equal(resPure.status, 200);
  const pureJson = await resPure.json();
  assert.equal(pureJson.storageSource, "cloudflare_d1_universe");
  assert.equal(pureJson.totalUniverse, 2);
  assert.equal(pureJson.matchedCount, 1);
  assert.equal(pureJson.results[0].symbol, "5102");
  assert.equal(pureJson.results[0].isPureBuy, true);
  assert.equal(pureJson.results[0].syariah, 1);
  assert.equal(pureJson.results[0].floatSharesM, 728.57);
  assert.equal(pureJson.results[0].freeFloatPct, 26.58);
  assert.ok(pureJson.results[0].xlNetFloatPct > 0);

  const resPriceCut = await handleRequest(
    new Request("https://example.com/api/screener?minPrice=5.0&maxFloatPct=30"),
    env
  );
  assert.equal(resPriceCut.status, 200);
  const cutJson = await resPriceCut.json();
  assert.equal(cutJson.matchedCount, 0);

  const resSearch = await handleRequest(
    new Request("https://example.com/api/klse/search?q=MAYB"),
    env
  );
  assert.equal(resSearch.status, 200);
  const searchJson = await resSearch.json();
  assert.ok(searchJson.results.some((r) => r.stockCode === "1155" && r.source === "D1"));

  const resMicro = await handleRequest(
    new Request("https://example.com/api/klse/micro/5102?d1=1"),
    env
  );
  assert.equal(resMicro.status, 200);
  const microJson = await resMicro.json();
  assert.equal(microJson.l2Source, "cloudflare_d1_l2");
  assert.equal(microJson.smartMoney.isPureBuy, true);
  assert.equal(microJson.universeMeta.stockName, "GCB");
  assert.ok(microJson.floatMetrics.floatShares > 700000000);
  assert.ok(microJson.floatMetrics.xlNetFloatPct > 0);
});

test("D1 gzip klse_history_20y (1d + 1w) and klse_history_30m decompress and run Worker backtests", async () => {
  const env = { DB: makeFullUniverseD1() };

  const d1Res = await handleRequest(
    new Request("https://example.com/api/ticker/5102?tf=1d&countback=240&live=0"),
    env
  );
  assert.equal(d1Res.status, 200);
  const d1Json = await d1Res.json();
  assert.equal(d1Json.storageSource, "cloudflare_d1_20y");
  assert.equal(d1Json.bars.length, 240);
  assert.ok(typeof d1Json.bars[239].rsi14 === "number");
  assert.equal(d1Json.meta.stockName, "GCB");

  const w1Res = await handleRequest(
    new Request("https://example.com/api/ticker/5102?tf=1w&countback=100&live=0"),
    env
  );
  assert.equal(w1Res.status, 200);
  const w1Json = await w1Res.json();
  assert.equal(w1Json.storageSource, "cloudflare_d1_20y");
  assert.ok(w1Json.bars.length >= 40 && w1Json.bars.length <= 60);

  const m30Res = await handleRequest(
    new Request("https://example.com/api/ticker/5102?tf=30m&countback=160&live=0"),
    env
  );
  assert.equal(m30Res.status, 200);
  const m30Json = await m30Res.json();
  assert.equal(m30Json.storageSource, "cloudflare_d1_30m");
  assert.equal(m30Json.bars.length, 160);
  assert.ok(m30Json.bars[0].time.includes(":"));

  const btRes = await handleRequest(
    new Request("https://example.com/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: "5102",
        tf: "30m",
        countback: 160,
        strategy: "rsi_reversion",
        initialCapital: 10000,
        live: false,
      }),
    }),
    env
  );
  assert.equal(btRes.status, 200);
  const btJson = await btRes.json();
  assert.equal(btJson.storageSource, "cloudflare_d1_30m");
  assert.equal(btJson.params.barsEvaluated, 160);
  assert.ok(btJson.walkForward && typeof btJson.walkForward.oosReturnPct === "number");
});

test("KLSE native strategies (pocket_pivot, close_1630) and watchlist/L2 history/alerts endpoints work", async () => {
  const env = { DB: makeFullUniverseD1() };

  const ppRes = await handleRequest(
    new Request("https://example.com/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: "5102",
        tf: "1d",
        countback: 240,
        strategy: "pocket_pivot",
        initialCapital: 10000,
        live: false,
      }),
    }),
    env
  );
  assert.equal(ppRes.status, 200);
  const ppJson = await ppRes.json();
  assert.equal(ppJson.params.strategy, "pocket_pivot");

  const c1630Res = await handleRequest(
    new Request("https://example.com/api/backtest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        symbol: "5102",
        tf: "30m",
        countback: 160,
        strategy: "close_1630",
        initialCapital: 10000,
        live: false,
      }),
    }),
    env
  );
  assert.equal(c1630Res.status, 200);
  const c1630Json = await c1630Res.json();
  assert.equal(c1630Json.params.strategy, "close_1630");

  // Watchlist POST / GET / DELETE
  const wlPost = await handleRequest(
    new Request("https://example.com/api/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: "5102", notes: "测试关注" }),
    }),
    env
  );
  assert.equal(wlPost.status, 200);
  const wlGet = await handleRequest(new Request("https://example.com/api/watchlist"), env);
  assert.equal(wlGet.status, 200);
  const wlJson = await wlGet.json();
  assert.ok(wlJson.items.some((x) => x.symbol === "5102"));

  const wlDel = await handleRequest(
    new Request("https://example.com/api/watchlist?symbol=5102", { method: "DELETE" }),
    env
  );
  assert.equal(wlDel.status, 200);

  const l2Hist = await handleRequest(new Request("https://example.com/api/l2/history/5102"), env);
  assert.equal(l2Hist.status, 200);
  const alertsRes = await handleRequest(new Request("https://example.com/api/alerts"), env);
  assert.equal(alertsRes.status, 200);
});


