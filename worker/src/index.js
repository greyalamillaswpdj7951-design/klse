import { runBacktest, STRATEGIES } from "./backtest.js";
import {
  aggregateDailyToWeekly,
  decodeGzipOhlcvB64,
  enrichBarsWithIndicators,
  fetchUdfBars,
  fetchUdfSymbolMeta,
  materializeTupleBars,
  mergeLocalWithLiveUdfDaily,
  mergeRaw30mWithLiveUdf,
  mergeRawDailyWithLiveUdf,
  normalizeTimeframe,
  searchUdfSymbols,
  summarizeUdfBars,
  SYMBOL_RE,
  TF_CONFIG,
} from "./klse_udf.js";
import { SEED_LATEST, SEED_TICKERS } from "./seed_data.js";
import {
  fetchCorporateActions,
  fetchPickastockNews,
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

async function readUniverseMeta(symbol, env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") return null;
  try {
    const row = await env.DB.prepare(
      `SELECT symbol, stock_name, company_name, market, sector, syariah, price, change_pct, week_52,
              volume, eps, dps, nta, pe, dy, roe, ptbv, mcap_m, rsi14, sma20, sma50, trend,
              bars_count, earliest_date, latest_date, data_source,
              issued_shares, float_shares, free_float_pct, insider_pct, institution_pct, float_source,
              updated_at
       FROM klse_universe WHERE symbol = ?`
    )
      .bind(symbol)
      .first();
    if (!row) return null;
    return {
      symbol: row.symbol,
      stockName: row.stock_name || row.symbol,
      companyName: row.company_name || row.stock_name || row.symbol,
      market: row.market || "MAIN",
      subSector: row.market || "KLSE",
      sector: row.sector || "KLSE",
      syariah: Number(row.syariah || 0),
      price: Number(row.price || 0),
      changePct: Number(row.change_pct || 0),
      week52: row.week_52 || "",
      eps: Number(row.eps || 0),
      dps: Number(row.dps || 0),
      nta: Number(row.nta || 0),
      pe: Number(row.pe || 0),
      dy: Number(row.dy || 0),
      roe: Number(row.roe || 0),
      ptbv: Number(row.ptbv || 0),
      mcapM: Number(row.mcap_m || 0),
      mcap: Math.round(Number(row.mcap_m || 0) * 1e6),
      barsCount: Number(row.bars_count || 0),
      earliestDate: row.earliest_date || "",
      latestDate: row.latest_date || "",
      dataSource: row.data_source || "",
      issuedShares: row.issued_shares ? Number(row.issued_shares) : null,
      floatShares: row.float_shares ? Number(row.float_shares) : null,
      freeFloatPct: row.free_float_pct !== null && row.free_float_pct !== undefined ? Number(row.free_float_pct) : null,
      insiderPct: row.insider_pct !== null && row.insider_pct !== undefined ? Number(row.insider_pct) : null,
      institutionPct: row.institution_pct !== null && row.institution_pct !== undefined ? Number(row.institution_pct) : null,
      floatSource: row.float_source || null,
    };
  } catch (_) {
    return null;
  }
}

async function readD1L2Snapshot(symbol, env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") return null;
  try {
    const row = await env.DB.prepare(
      `SELECT symbol, has_l2, smart_buy_shares, smart_sell_shares, smart_net_rm, active_buy_ratio,
              buy_count_xl, sell_count_xl, churn, is_dump_trap, is_wash_trading,
              is_pure_buy, is_zero_banker, status, rows_json, updated_at
       FROM klse_l2_agg WHERE symbol = ?`
    )
      .bind(symbol)
      .first();
    if (!row) return null;
    let rows = [];
    try {
      const parsed = JSON.parse(row.rows_json || "[]");
      if (Array.isArray(parsed)) rows = parsed;
    } catch (_) {}
    return {
      code: row.symbol,
      hasL2: Number(row.has_l2) === 1,
      rows,
      smartBuyShares: Number(row.smart_buy_shares || 0),
      smartSellShares: Number(row.smart_sell_shares || 0),
      smartNetRm: Number(row.smart_net_rm || 0),
      activeBuyRatio: Number(row.active_buy_ratio ?? 50),
      buyCountXl: Number(row.buy_count_xl || 0),
      sellCountXl: Number(row.sell_count_xl || 0),
      churn: Number(row.churn || 0),
      isDumpTrap: Number(row.is_dump_trap) === 1,
      isWashTrading: Number(row.is_wash_trading) === 1,
      isPureBuy: Number(row.is_pure_buy) === 1,
      isZeroBanker: Number(row.is_zero_banker) === 1,
      status: row.status || "未知/無L2數據",
      updatedAt: row.updated_at || null,
      source: "cloudflare_d1_l2",
    };
  } catch (_) {
    return null;
  }
}

async function searchD1Universe(query, env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") return [];
  const q = String(query || "").trim().toUpperCase();
  if (!q || q.length < 1) return [];
  try {
    const like = `%${q}%`;
    const prefix = `${q}%`;
    const res = await env.DB.prepare(
      `SELECT symbol, stock_name, company_name, sector, market, syariah, price, change_pct,
              pe, dy, roe, mcap_m, rsi14, trend, bars_count
       FROM klse_universe
       WHERE symbol LIKE ? OR UPPER(stock_name) LIKE ? OR UPPER(company_name) LIKE ?
       ORDER BY CASE WHEN symbol = ? THEN 0 WHEN symbol LIKE ? OR UPPER(stock_name) LIKE ? THEN 1 ELSE 2 END,
                COALESCE(mcap_m, 0) DESC
       LIMIT 15`
    )
      .bind(like, like, like, q, prefix, prefix)
      .all();
    return (res?.results || []).map((r) => ({
      stockCode: r.symbol,
      stockName: r.stock_name || r.symbol,
      companyName: r.company_name || r.stock_name || r.symbol,
      sector: r.sector || "KLSE",
      market: r.market || "MAIN",
      syariah: Number(r.syariah || 0),
      price: Number(r.price || 0),
      changePct: Number(r.change_pct || 0),
      pe: Number(r.pe || 0),
      dy: Number(r.dy || 0),
      roe: Number(r.roe || 0),
      mcapM: Number(r.mcap_m || 0),
      mcap: Math.round(Number(r.mcap_m || 0) * 1e6),
      rsi14: r.rsi14 === null || r.rsi14 === undefined ? null : Number(r.rsi14),
      trend: r.trend || null,
      barsCount: Number(r.bars_count || 0),
      source: "D1",
    }));
  } catch (_) {
    return [];
  }
}

async function readD1ArchiveHistory(sym, tf, env, countback, mergeLive) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") return null;
  if (tf !== "1d" && tf !== "1w" && tf !== "30m") return null;

  try {
    if (tf === "1d" || tf === "1w") {
      const [row, meta] = await Promise.all([
        env.DB.prepare(
          `SELECT source, earliest_date, latest_date, bars_count, ohlcv_gz_b64
           FROM klse_history_20y WHERE symbol = ?`
        )
          .bind(sym)
          .first(),
        readUniverseMeta(sym, env),
      ]);
      if (!row || !row.ohlcv_gz_b64) return null;

      const rawTuples = await decodeGzipOhlcvB64(row.ohlcv_gz_b64, `1d:${sym}:${row.latest_date || ""}`);
      if (!rawTuples || rawTuples.length === 0) return null;

      const dailyLimit = tf === "1w"
        ? Math.min(rawTuples.length, Math.max(countback * 5 + 320, 1500))
        : Math.min(rawTuples.length, countback + 60);
      let rawBars = materializeTupleBars(rawTuples, dailyLimit);
      let liveMerged = false;

      if (mergeLive && isKlseCode(sym)) {
        const merged = await mergeRawDailyWithLiveUdf(rawBars, sym);
        rawBars = merged.bars;
        liveMerged = merged.liveMerged;
      }

      let prepared = tf === "1w" ? aggregateDailyToWeekly(rawBars) : rawBars;
      if (prepared.length > countback + 60) {
        prepared = prepared.slice(prepared.length - (countback + 60));
      }
      let bars = enrichBarsWithIndicators(prepared, tf);
      if (bars.length > countback) {
        bars = bars.slice(bars.length - countback);
      }

      const srcLabel = `d1_20y_${row.source || "archive"}${liveMerged ? "+live_udf" : ""}`;
      const summary = summarizeUdfBars(sym, bars, meta, tf, srcLabel);
      if (summary && meta) {
        summary.syariah = meta.syariah;
        summary.pe = meta.pe;
        summary.dy = meta.dy;
        summary.roe = meta.roe;
        summary.mcapM = meta.mcapM;
        summary.sector = meta.sector;
        summary.market = meta.market;
      }

      return {
        data: {
          symbol: sym,
          timeframe: tf,
          liveMerged,
          updatedAt: bars[bars.length - 1]?.date || row.latest_date,
          meta,
          archiveInfo: {
            table: "klse_history_20y",
            source: row.source,
            earliest: row.earliest_date,
            latest: row.latest_date,
            totalBars: Number(row.bars_count || rawTuples.length),
            returnedBars: bars.length,
          },
          summary,
          bars,
        },
        storageSource: liveMerged ? "cloudflare_d1_20y+klse_udf" : "cloudflare_d1_20y",
      };
    }

    // tf === "30m"
    const [row, meta] = await Promise.all([
      env.DB.prepare(
        `SELECT source, earliest_time, latest_time, bars_count, ohlcv_gz_b64
         FROM klse_history_30m WHERE symbol = ?`
      )
        .bind(sym)
        .first(),
      readUniverseMeta(sym, env),
    ]);
    if (!row || !row.ohlcv_gz_b64) return null;

    const rawTuples = await decodeGzipOhlcvB64(row.ohlcv_gz_b64, `30m:${sym}:${row.latest_time || ""}`);
    if (!rawTuples || rawTuples.length === 0) return null;

    let rawBars = materializeTupleBars(rawTuples, Math.min(rawTuples.length, countback + 60));
    let liveMerged = false;
    if (mergeLive && isKlseCode(sym)) {
      const merged = await mergeRaw30mWithLiveUdf(rawBars, sym);
      rawBars = merged.bars;
      liveMerged = merged.liveMerged;
    }
    let bars = enrichBarsWithIndicators(rawBars, "30m");
    if (bars.length > countback) {
      bars = bars.slice(bars.length - countback);
    }

    const srcLabel = `d1_30m_${row.source || "archive"}${liveMerged ? "+live_udf" : ""}`;
    const summary = summarizeUdfBars(sym, bars, meta, "30m", srcLabel);
    if (summary && meta) {
      summary.syariah = meta.syariah;
      summary.pe = meta.pe;
      summary.dy = meta.dy;
      summary.roe = meta.roe;
      summary.mcapM = meta.mcapM;
      summary.sector = meta.sector;
      summary.market = meta.market;
    }

    return {
      data: {
        symbol: sym,
        timeframe: "30m",
        liveMerged,
        updatedAt: bars[bars.length - 1]?.time || row.latest_time,
        meta,
        archiveInfo: {
          table: "klse_history_30m",
          source: row.source,
          earliest: row.earliest_time,
          latest: row.latest_time,
          totalBars: Number(row.bars_count || rawTuples.length),
          returnedBars: bars.length,
        },
        summary,
        bars,
      },
      storageSource: liveMerged ? "cloudflare_d1_30m+klse_udf" : "cloudflare_d1_30m",
    };
  } catch (_) {
    return null;
  }
}

async function readTickerForTimeframe(symbolInput, tfInput = "1d", env = {}, countback = 500, mergeLive = true) {
  const sym = String(symbolInput || "").trim().toUpperCase();
  const tf = normalizeTimeframe(tfInput);

  // 1) D1 20-year daily/weekly & 2-year 30m archives first (covers all 1,390+ KLSE tickers)
  const archived = await readD1ArchiveHistory(sym, tf, env, countback, mergeLive);
  if (archived && archived.data) {
    return archived;
  }

  // 2) Stored watchlist / test snapshot fallback (ticker_series, R2, seed_data)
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

    if (bars.length > countback) {
      bars = bars.slice(bars.length - countback);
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

  // 3) Live KLSE Screener UDF fallback for non-archived timeframes (1m..4h) or warrants (11551L)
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
  const maxRsi = url.searchParams.has("maxRsi") && url.searchParams.get("maxRsi") !== ""
    ? Number(url.searchParams.get("maxRsi"))
    : 100;
  const minRsi = url.searchParams.has("minRsi") && url.searchParams.get("minRsi") !== ""
    ? Number(url.searchParams.get("minRsi"))
    : null;
  const trend = (url.searchParams.get("trend") || "").trim().toUpperCase();
  const market = (url.searchParams.get("market") || "").trim().toUpperCase();
  const syariahParam = url.searchParams.get("syariah");
  const l2 = (url.searchParams.get("l2") || "").trim().toUpperCase();
  const q = (url.searchParams.get("q") || "").trim().toUpperCase();
  const maxPe = url.searchParams.has("maxPe") && url.searchParams.get("maxPe") !== ""
    ? Number(url.searchParams.get("maxPe"))
    : null;
  const minDy = url.searchParams.has("minDy") && url.searchParams.get("minDy") !== ""
    ? Number(url.searchParams.get("minDy"))
    : null;
  const minRoe = url.searchParams.has("minRoe") && url.searchParams.get("minRoe") !== ""
    ? Number(url.searchParams.get("minRoe"))
    : null;
  const minMcap = url.searchParams.has("minMcap") && url.searchParams.get("minMcap") !== ""
    ? Number(url.searchParams.get("minMcap"))
    : null;
  const minPrice = url.searchParams.has("minPrice") && url.searchParams.get("minPrice") !== ""
    ? Number(url.searchParams.get("minPrice"))
    : null;
  const maxFloatPct = url.searchParams.has("maxFloatPct") && url.searchParams.get("maxFloatPct") !== ""
    ? Number(url.searchParams.get("maxFloatPct"))
    : null;
  const minBuyRatio = url.searchParams.has("minBuyRatio") && url.searchParams.get("minBuyRatio") !== ""
    ? Number(url.searchParams.get("minBuyRatio"))
    : null;
  const sortKey = (url.searchParams.get("sort") || "smart_net").trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 80)));
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));

  const includeInvalid = url.searchParams.get("includeInvalid") === "1";
  const watchlistOnly = url.searchParams.get("watchlistOnly") === "1";

  if (env && env.DB && typeof env.DB.prepare === "function") {
    // Check if full KLSE universe table is populated
    let universeCount = 0;
    try {
      const cntRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM klse_universe").first();
      universeCount = Number(cntRow?.cnt || 0);
    } catch (_) {}

    if (universeCount > 0) {
      const conds = [];
      const params = [];

      if (!includeInvalid) {
        conds.push("u.price IS NOT NULL AND u.price > 0");
      }
      if (watchlistOnly) {
        conds.push("u.symbol IN (SELECT symbol FROM watchlist)");
      }
      if (q) {
        const like = `%${q}%`;
        conds.push("(u.symbol LIKE ? OR UPPER(u.stock_name) LIKE ? OR UPPER(u.company_name) LIKE ?)");
        params.push(like, like, like);
      }
      if (market && market !== "ALL") {
        conds.push("UPPER(u.market) = ?");
        params.push(market);
      }
      if (syariahParam === "1" || syariahParam === "true") {
        conds.push("u.syariah = 1");
      } else if (syariahParam === "0" || syariahParam === "false") {
        conds.push("u.syariah = 0");
      }
      if (trend && ["UPTREND", "DOWNTREND", "CONSOLIDATION"].includes(trend)) {
        conds.push("u.trend = ?");
        params.push(trend);
      }
      if (Number.isFinite(maxRsi) && maxRsi < 100) {
        conds.push("u.rsi14 IS NOT NULL AND u.rsi14 <= ?");
        params.push(maxRsi);
      }
      if (minRsi !== null && Number.isFinite(minRsi) && minRsi > 0) {
        conds.push("u.rsi14 IS NOT NULL AND u.rsi14 >= ?");
        params.push(minRsi);
      }
      if (maxPe !== null && Number.isFinite(maxPe) && maxPe > 0) {
        conds.push("u.pe IS NOT NULL AND u.pe > 0 AND u.pe <= ?");
        params.push(maxPe);
      }
      if (minDy !== null && Number.isFinite(minDy) && minDy > 0) {
        conds.push("u.dy IS NOT NULL AND u.dy >= ?");
        params.push(minDy);
      }
      if (minRoe !== null && Number.isFinite(minRoe)) {
        conds.push("u.roe IS NOT NULL AND u.roe >= ?");
        params.push(minRoe);
      }
      if (minMcap !== null && Number.isFinite(minMcap) && minMcap > 0) {
        conds.push("u.mcap_m IS NOT NULL AND u.mcap_m >= ?");
        params.push(minMcap);
      }
      if (minPrice !== null && Number.isFinite(minPrice) && minPrice > 0) {
        conds.push("u.price IS NOT NULL AND u.price >= ?");
        params.push(minPrice);
      }
      if (maxFloatPct !== null && Number.isFinite(maxFloatPct) && maxFloatPct > 0 && maxFloatPct < 100) {
        conds.push("u.free_float_pct IS NOT NULL AND u.free_float_pct > 0 AND u.free_float_pct <= ?");
        params.push(maxFloatPct);
      }
      if (l2 === "PURE_BUY") {
        conds.push("l.is_pure_buy = 1");
      } else if (l2 === "HAS_L2") {
        conds.push("l.has_l2 = 1");
      } else if (l2 === "NO_TRAP") {
        conds.push("COALESCE(l.is_dump_trap, 0) = 0 AND COALESCE(l.is_wash_trading, 0) = 0");
      } else if (l2 === "DUMP_TRAP") {
        conds.push("l.is_dump_trap = 1");
      } else if (l2 === "WASH") {
        conds.push("l.is_wash_trading = 1");
      }
      if (minBuyRatio !== null && Number.isFinite(minBuyRatio) && minBuyRatio > 0) {
        conds.push("l.has_l2 = 1 AND l.active_buy_ratio >= ?");
        params.push(minBuyRatio);
      }
      const stageParam = (url.searchParams.get("stage") || "").trim().toUpperCase();
      if (stageParam) {
        const stages = stageParam.split(",").map((s) => s.trim()).filter((s) => ["S1", "S2", "S3", "S4"].includes(s));
        if (stages.length === 1) {
          conds.push("u.stage = ?");
          params.push(stages[0]);
        } else if (stages.length > 1) {
          conds.push(`u.stage IN (${stages.map(() => "?").join(",")})`);
          params.push(...stages);
        }
      }
      const minC = url.searchParams.has("minC") && url.searchParams.get("minC") !== "" ? Number(url.searchParams.get("minC")) : null;
      if (minC !== null && Number.isFinite(minC) && minC > 0) {
        conds.push("COALESCE(u.c_count, 0) >= ?");
        params.push(minC);
      }
      const minTailScore = url.searchParams.has("minTailScore") && url.searchParams.get("minTailScore") !== "" ? Number(url.searchParams.get("minTailScore")) : null;
      if (minTailScore !== null && Number.isFinite(minTailScore) && minTailScore > 0) {
        conds.push("u.tail_score IS NOT NULL AND u.tail_score >= ?");
        params.push(minTailScore);
      }

      const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
      const sortMap = {
        smart_net: "COALESCE(l.smart_net_rm, -1000000000) DESC, COALESCE(l.active_buy_ratio, 0) DESC, COALESCE(u.mcap_m, 0) DESC",
        c_count_desc: "COALESCE(u.c_count, 0) DESC, COALESCE(l.smart_net_rm, -1000000000) DESC",
        tail_score_desc: "COALESCE(u.tail_score, -1) DESC, COALESCE(l.smart_net_rm, -1000000000) DESC",
        xl_float_desc: "CASE WHEN u.float_shares > 0 AND l.has_l2 = 1 THEN ((l.smart_buy_shares - l.smart_sell_shares) * 100.0 / u.float_shares) ELSE -999999 END DESC, COALESCE(l.smart_net_rm, -1000000000) DESC",
        float_asc: "CASE WHEN u.float_shares > 0 THEN 0 ELSE 1 END ASC, COALESCE(u.float_shares, 1000000000000) ASC",
        rsi_asc: "CASE WHEN u.rsi14 IS NULL THEN 1 ELSE 0 END ASC, u.rsi14 ASC, COALESCE(u.mcap_m, 0) DESC",
        rsi_desc: "COALESCE(u.rsi14, -1) DESC",
        dy_desc: "COALESCE(u.dy, -1) DESC, COALESCE(u.mcap_m, 0) DESC",
        roe_desc: "COALESCE(u.roe, -999) DESC, COALESCE(u.mcap_m, 0) DESC",
        pe_asc: "CASE WHEN u.pe > 0 THEN 0 ELSE 1 END ASC, COALESCE(u.pe, 999999) ASC",
        mcap_desc: "COALESCE(u.mcap_m, -1) DESC",
        chg_desc: "COALESCE(u.change_pct, -999) DESC",
        buy_ratio_desc: "COALESCE(l.active_buy_ratio, -1) DESC, COALESCE(l.smart_net_rm, 0) DESC",
      };
      const orderBy = sortMap[sortKey] || sortMap.smart_net;

      const countSql = `SELECT COUNT(*) AS matched
                        FROM klse_universe u
                        LEFT JOIN klse_l2_agg l ON u.symbol = l.symbol
                        ${whereSql}`;
      const listSql = `SELECT u.symbol, u.stock_name, u.company_name, u.market, u.sector, u.sub_sector, u.syariah,
                              u.price, u.change_pct, u.pe, u.dy, u.roe, u.ptbv, u.mcap_m,
                              u.rsi14, u.sma20, u.sma50, u.trend, u.stage, u.c_count, u.tail_score,
                              u.bars_count, u.earliest_date, u.latest_date, u.data_source,
                              u.issued_shares, u.float_shares, u.free_float_pct, u.insider_pct, u.institution_pct, u.float_source,
                              l.has_l2, l.smart_buy_shares, l.smart_sell_shares, l.smart_net_rm, l.active_buy_ratio, l.buy_count_xl, l.sell_count_xl,
                              l.churn, l.is_pure_buy, l.is_dump_trap, l.is_wash_trading, l.status AS l2_status
                       FROM klse_universe u
                       LEFT JOIN klse_l2_agg l ON u.symbol = l.symbol
                       ${whereSql}
                       ORDER BY ${orderBy}
                       LIMIT ? OFFSET ?`;

      const [matchedRow, listRes] = await Promise.all([
        env.DB.prepare(countSql).bind(...params).first(),
        env.DB.prepare(listSql).bind(...params, limit, offset).all(),
      ]);

      const results = (listRes?.results || []).map((r) => {
        const floatSh = r.float_shares ? Number(r.float_shares) : null;
        const issuedSh = r.issued_shares ? Number(r.issued_shares) : null;
        const netXlSh = Number(r.smart_buy_shares || 0) - Number(r.smart_sell_shares || 0);
        const xlNetFloatPct = floatSh && floatSh > 0 && Number(r.has_l2) === 1
          ? Math.round((netXlSh / floatSh) * 100000) / 1000
          : null;
        return {
          symbol: r.symbol,
          stockName: r.stock_name || r.symbol,
          companyName: r.company_name || r.stock_name || r.symbol,
          market: r.market || "MAIN",
          sector: r.sector || "KLSE",
          subSector: r.sub_sector || null,
          stage: r.stage || "S1",
          cCount: Number(r.c_count || 0),
          tailScore: r.tail_score !== null && r.tail_score !== undefined ? Number(r.tail_score) : null,
          syariah: Number(r.syariah || 0),
          as_of_date: r.latest_date || "",
          close: Number(r.price || 0),
          change_pct_1d: Number(r.change_pct || 0),
          pe: Number(r.pe || 0),
          dy: Number(r.dy || 0),
          roe: Number(r.roe || 0),
          ptbv: Number(r.ptbv || 0),
          mcapM: Number(r.mcap_m || 0),
          issuedSharesM: issuedSh ? Math.round((issuedSh / 1e6) * 100) / 100 : null,
          floatSharesM: floatSh ? Math.round((floatSh / 1e6) * 100) / 100 : null,
          freeFloatPct: r.free_float_pct !== null && r.free_float_pct !== undefined ? Number(r.free_float_pct) : null,
          insiderPct: r.insider_pct !== null && r.insider_pct !== undefined ? Number(r.insider_pct) : null,
          institutionPct: r.institution_pct !== null && r.institution_pct !== undefined ? Number(r.institution_pct) : null,
          floatSource: r.float_source || null,
          floatWarning: (r.float_source === "issued_only" || (r.free_float_pct !== null && Number(r.free_float_pct) > 95))
            ? "未扣减机构/主权锁仓或ETF/REIT"
            : null,
          xlNetFloatPct,
          rsi14: r.rsi14 === null || r.rsi14 === undefined ? null : Number(r.rsi14),
          sma20: r.sma20 === null || r.sma20 === undefined ? null : Number(r.sma20),
          sma50: r.sma50 === null || r.sma50 === undefined ? null : Number(r.sma50),
          trend: r.trend || "CONSOLIDATION",
          barsCount: Number(r.bars_count || 0),
          earliestDate: r.earliest_date || "",
          latestDate: r.latest_date || "",
          dataSource: r.data_source || "",
          hasL2: Number(r.has_l2) === 1,
          smartNetRm: Number(r.smart_net_rm || 0),
          activeBuyRatio: Number(r.active_buy_ratio ?? 50),
          buyCountXl: Number(r.buy_count_xl || 0),
          sellCountXl: Number(r.sell_count_xl || 0),
          churn: Number(r.churn || 0),
          isPureBuy: Number(r.is_pure_buy) === 1,
          isDumpTrap: Number(r.is_dump_trap) === 1,
          isWashTrading: Number(r.is_wash_trading) === 1,
          l2Status: r.l2_status || "無L2",
        };
      });

      return {
        storageSource: "cloudflare_d1_universe",
        totalUniverse: universeCount,
        matchedCount: Number(matchedRow?.matched || results.length),
        limit,
        offset,
        results,
      };
    }

    // Legacy / empty-universe unit test fallback via ticker_series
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
      totalUniverse: results.length,
      matchedCount: results.length,
      results,
    };
  }

  const { data, storageSource } = await readLatest(env);
  const rows = (data?.summaries || []).filter((s) => {
    if ((s.rsi14 ?? 50) > (Number.isFinite(maxRsi) ? maxRsi : 100)) return false;
    if (trend && s.trend !== trend) return false;
    return true;
  });
  return {
    storageSource,
    totalUniverse: rows.length,
    matchedCount: rows.length,
    results: rows,
  };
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
    let d1Stats = null;
    if (env && env.DB && typeof env.DB.prepare === "function") {
      try {
        const tables = ["klse_universe", "klse_history_20y", "klse_history_30m", "klse_l2_agg", "klse_l2_daily", "watchlist", "alert_logs"];
        const stats = {};
        for (const t of tables) {
          try {
            const r = await env.DB.prepare(`SELECT COUNT(*) AS cnt, MAX(updated_at) AS latest FROM ${t}`).first().catch(() => null);
            if (r) {
              stats[t] = { count: Number(r.cnt || 0), latestUpdate: r.latest || null };
            } else {
              const r2 = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).first().catch(() => null);
              if (r2) stats[t] = { count: Number(r2.cnt || 0) };
            }
          } catch (_) {}
        }
        d1Stats = stats;
      } catch (_) {}
    }
    return jsonResponse({
      ok: true,
      storageSource,
      updatedAt: data?.updatedAt || null,
      symbols: data?.symbols || [],
      strategies: STRATEGIES,
      timeframes: TF_CONFIG,
      d1Stats,
    });
  }

  if (request.method === "GET" && path === "/api/latest") {
    const { data, storageSource } = await readLatest(env);
    if (!data) return jsonResponse({ error: "No latest snapshot found" }, 404);
    return jsonResponse({ ...data, storageSource });
  }

  if (request.method === "GET" && path === "/api/klse/search") {
    const q = url.searchParams.get("q") || url.searchParams.get("query") || "";
    const trimmed = String(q).trim();
    const [d1Items, udfItems] = await Promise.all([
      searchD1Universe(trimmed, env),
      trimmed.length >= 2 ? searchUdfSymbols(trimmed) : Promise.resolve([]),
    ]);
    const merged = [];
    const seen = new Set();
    for (const it of d1Items) {
      if (!it || !it.stockCode || seen.has(it.stockCode)) continue;
      seen.add(it.stockCode);
      merged.push(it);
    }
    for (const it of udfItems) {
      if (!it || !it.stockCode || seen.has(it.stockCode)) continue;
      seen.add(it.stockCode);
      merged.push(it);
    }
    return jsonResponse({ query: q, count: merged.length, results: merged.slice(0, 20) });
  }

  if (request.method === "GET" && path === "/api/klse/symbol") {
    const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
    const [uMeta, udfMeta] = await Promise.all([
      readUniverseMeta(symbol, env),
      fetchUdfSymbolMeta(symbol),
    ]);
    const meta = uMeta || udfMeta;
    if (!meta) return jsonResponse({ error: `Symbol not found: ${symbol}` }, 404);
    return jsonResponse({ symbol, meta });
  }

  if (request.method === "GET" && path === "/api/klse/history") {
    const symbol = (url.searchParams.get("symbol") || "1155").trim().toUpperCase();
    const tf = normalizeTimeframe(url.searchParams.get("tf") || url.searchParams.get("resolution") || "1d");
    const countback = Math.min(6000, Math.max(60, Number(url.searchParams.get("countback") || 500)));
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
    const preferD1 = url.searchParams.get("d1") === "1";
    const [bundle, d1L2, universeMeta] = await Promise.all([
      fetchStockFundamentalBundle(symbol, Number.isFinite(priceHint) ? priceHint : 0),
      readD1L2Snapshot(symbol, env),
      readUniverseMeta(symbol, env),
    ]);
    const finalBundle = {
      ...(bundle || { code: symbol }),
      universeMeta: universeMeta || null,
    };
    if ((preferD1 || !finalBundle.smartMoney?.hasL2) && d1L2) {
      finalBundle.smartMoney = d1L2;
      finalBundle.l2Source = "cloudflare_d1_l2";
    } else if (finalBundle.smartMoney?.hasL2) {
      finalBundle.l2Source = "live_tradewizard";
      finalBundle.d1L2Fallback = d1L2 || null;
    }

    const issuedShares = Number(finalBundle.profile?.issuedQuantity || universeMeta?.issuedShares || 0) || null;
    const holders = Array.isArray(finalBundle.shareholders) ? finalBundle.shareholders : [];
    const twTopPct = holders.reduce((acc, h) => acc + Number(h?.percentageValue || 0), 0);
    let floatShares = universeMeta?.floatShares ? Number(universeMeta.floatShares) : null;
    let floatSource = universeMeta?.floatSource || null;
    if (!floatShares && issuedShares && holders.length > 0 && twTopPct > 0) {
      floatShares = Math.round(issuedShares * (1 - Math.min(85, twTopPct) / 100));
      floatSource = "live_tw_est";
    }
    const freeFloatPct = issuedShares && floatShares
      ? Math.round(Math.min(100, Math.max(0, (floatShares / issuedShares) * 100)) * 100) / 100
      : (universeMeta?.freeFloatPct ?? null);

    const sm = finalBundle.smartMoney;
    const xlNetShares = sm?.hasL2 ? Number(sm.smartBuyShares || 0) - Number(sm.smartSellShares || 0) : 0;
    const dayVolShares = Array.isArray(sm?.rows)
      ? sm.rows.reduce((acc, r) => acc + Number(r?.totalVol || 0), 0)
      : 0;
    finalBundle.floatMetrics = {
      issuedShares,
      floatShares,
      freeFloatPct,
      insiderPct: universeMeta?.insiderPct ?? null,
      institutionPct: universeMeta?.institutionPct ?? null,
      twTopHoldersSumPct: holders.length ? Math.round(twTopPct * 100) / 100 : null,
      floatSource,
      xlNetShares,
      xlNetFloatPct: floatShares && sm?.hasL2 ? Math.round((xlNetShares / floatShares) * 100000) / 1000 : null,
      dayTurnFloatPct: floatShares && dayVolShares > 0 ? Math.round((dayVolShares / floatShares) * 100000) / 1000 : null,
    };

    if ((!Array.isArray(finalBundle.news) || finalBundle.news.length === 0) && universeMeta?.stockName) {
      finalBundle.news = await fetchPickastockNews(symbol, universeMeta.stockName);
    }

    return jsonResponse(finalBundle);
  }

  if (request.method === "GET" && path.startsWith("/api/klse/smart-money/")) {
    const symbol = decodeURIComponent(path.slice("/api/klse/smart-money/".length)).trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      return jsonResponse({ error: `Invalid symbol: ${symbol}` }, 400);
    }
    const priceHint = Number(url.searchParams.get("price") || 0);
    const [agg, d1L2] = await Promise.all([
      fetchSmartMoneyAgg(symbol, Number.isFinite(priceHint) ? priceHint : 0),
      readD1L2Snapshot(symbol, env),
    ]);
    const chosen = (agg && agg.hasL2) ? agg : (d1L2 || agg);
    if (!chosen) return jsonResponse({ error: `Smart money unavailable: ${symbol}` }, 502);
    return jsonResponse(chosen);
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
    const countback = Math.min(6000, Math.max(60, Number(url.searchParams.get("countback") || 500)));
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
      const countback = Math.min(6000, Math.max(120, Number(body.countback || 500)));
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

  if (request.method === "GET" && path.startsWith("/api/l2/history/")) {
    const symbol = decodeURIComponent(path.slice("/api/l2/history/".length)).trim().toUpperCase();
    if (!SYMBOL_RE.test(symbol)) {
      return jsonResponse({ error: `Invalid symbol: ${symbol}` }, 400);
    }
    if (!env?.DB?.prepare) return jsonResponse({ symbol, history: [] });
    try {
      const res = await env.DB.prepare(
        `SELECT trade_date, smart_buy_shares, smart_sell_shares, smart_net_rm,
                active_buy_ratio, buy_count_xl, sell_count_xl, churn,
                is_pure_buy, is_dump_trap, is_wash_trading, status, xl_net_float_pct
         FROM klse_l2_daily
         WHERE symbol = ?
         ORDER BY trade_date DESC
         LIMIT 60`
      ).bind(symbol).all();
      return jsonResponse({ symbol, history: res?.results || [] });
    } catch (_) {
      return jsonResponse({ symbol, history: [] });
    }
  }

  if (path === "/api/watchlist") {
    if (!env?.DB?.prepare) return jsonResponse({ items: [] });
    if (request.method === "GET") {
      try {
        const res = await env.DB.prepare(
          `SELECT w.symbol, w.notes, w.alert_enabled, w.added_at,
                  u.stock_name, u.price, u.change_pct, u.rsi14, u.trend, u.free_float_pct,
                  l.smart_net_rm, l.active_buy_ratio, l.is_pure_buy, l.is_dump_trap, l.status AS l2_status
           FROM watchlist w
           LEFT JOIN klse_universe u ON w.symbol = u.symbol
           LEFT JOIN klse_l2_agg l ON w.symbol = l.symbol
           ORDER BY w.added_at DESC`
        ).all();
        return jsonResponse({ items: res?.results || [] });
      } catch (_) {
        return jsonResponse({ items: [] });
      }
    }
    if (request.method === "POST") {
      try {
        const body = await request.json();
        const symbol = String(body.symbol || "").trim().toUpperCase();
        if (!SYMBOL_RE.test(symbol)) return jsonResponse({ error: "Invalid symbol" }, 400);
        const notes = String(body.notes || "").slice(0, 120);
        const alertEnabled = body.alertEnabled === false ? 0 : 1;
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO watchlist (symbol, notes, alert_enabled, added_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(symbol) DO UPDATE SET notes=excluded.notes, alert_enabled=excluded.alert_enabled`
        ).bind(symbol, notes, alertEnabled, now).run();
        return jsonResponse({ ok: true, symbol, addedAt: now });
      } catch (err) {
        return jsonResponse({ error: err.message || "Failed to save watchlist" }, 400);
      }
    }
    if (request.method === "DELETE") {
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!SYMBOL_RE.test(symbol)) return jsonResponse({ error: "Invalid symbol" }, 400);
      await env.DB.prepare("DELETE FROM watchlist WHERE symbol = ?").bind(symbol).run();
      return jsonResponse({ ok: true, symbol });
    }
  }

  if (request.method === "GET" && path === "/api/alerts") {
    if (!env?.DB?.prepare) return jsonResponse({ alerts: [] });
    try {
      const res = await env.DB.prepare(
        `SELECT id, created_at, trade_date, symbol, alert_type, severity, message_zh, delivered_channel
         FROM alert_logs
         ORDER BY id DESC
         LIMIT 30`
      ).all();
      return jsonResponse({ alerts: res?.results || [] });
    } catch (_) {
      return jsonResponse({ alerts: [] });
    }
  }

  return jsonResponse({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cacheable =
      request.method === "GET" &&
      (url.pathname.startsWith("/api/klse/micro/") || url.pathname === "/api/klse/history") &&
      typeof caches !== "undefined" &&
      caches.default;

    if (cacheable) {
      const hit = await caches.default.match(request);
      if (hit) return hit;
    }

    const resp = await handleRequest(request, env);
    if (cacheable && resp.status === 200) {
      const cloned = new Response(resp.body, resp);
      cloned.headers.set("Cache-Control", "public, max-age=60");
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(caches.default.put(request, cloned.clone()));
      }
      return cloned;
    }
    return resp;
  },
};
