/**
 * Pure JavaScript quantitative backtest engine.
 * Runs identically inside Cloudflare Workers (/api/backtest) and Node tests.
 */

export const STRATEGIES = [
  {
    id: "sma_cross",
    name: "SMA 均线趋势交叉",
    description: "收盘站上快/慢均线金叉买入，死叉卖出（默认 SMA20 / SMA50）",
  },
  {
    id: "rsi_reversion",
    name: "RSI 均值回归",
    description: "RSI14 低于超卖阈值买入，高于超买阈值卖出",
  },
  {
    id: "macd_momentum",
    name: "MACD 动量柱反转",
    description: "MACD 柱状图由负转正金叉买入，由正转负卖出",
  },
  {
    id: "bb_breakout",
    name: "布林带均值回归",
    description: "价格跌破下轨买入，回到中轨/上轨卖出",
  },
  {
    id: "pocket_pivot",
    name: "KLSE 口袋支点 (Pocket Pivot)",
    description: "放量突破近10日最大阴线成交量且站上均线买入，跌破快线或持有N根退出",
  },
  {
    id: "close_1630",
    name: "KLSE 16:30 尾盘效应 (30m)",
    description: "适用30分钟周期：16:00/16:30 尾盘时段买入，次日早盘 09:30/10:00 卖出",
  },
];

function computeSmaSeries(bars, period) {
  const out = new Array(bars.length).fill(null);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i].close;
    if (i >= period) sum -= bars[i - period].close;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function roundPrice(n) {
  if (!Number.isFinite(n)) return 0;
  const factor = Math.abs(n) < 1 ? 10000 : Math.abs(n) < 10 ? 1000 : 100;
  return Math.round(n * factor) / factor;
}

/**
 * Execute a bar-by-bar long-only backtest with friction & risk controls.
 */
export function runBacktest(bars, rawParams = {}) {
  if (!Array.isArray(bars) || bars.length < 30) {
    throw new Error("Insufficient historical bars for backtest (need at least 30 bars).");
  }

  const strategy = String(rawParams.strategy || "sma_cross");
  const timeframe = String(rawParams.tf || rawParams.timeframe || "1d").toLowerCase();
  const barsPerYear = Math.max(12, Math.min(245 * 360, Number(rawParams.barsPerYear ?? 245)));
  const initialCapital = Math.max(100, Number(rawParams.initialCapital ?? 10000));
  const fastPeriod = Math.max(2, Math.min(100, Number(rawParams.fastPeriod ?? 20)));
  const slowPeriod = Math.max(fastPeriod + 1, Math.min(250, Number(rawParams.slowPeriod ?? 50)));
  const rsiOversold = Math.max(5, Math.min(49, Number(rawParams.rsiOversold ?? 35)));
  const rsiOverbought = Math.max(51, Math.min(95, Number(rawParams.rsiOverbought ?? 70)));
  const stopLossPct = Math.max(0, Math.min(50, Number(rawParams.stopLossPct ?? 0)));
  const takeProfitPct = Math.max(0, Math.min(200, Number(rawParams.takeProfitPct ?? 0)));
  const commissionBps = Math.max(0, Math.min(100, Number(rawParams.commissionBps ?? 5)));
  const slippageBps = Math.max(0, Math.min(100, Number(rawParams.slippageBps ?? 5)));

  const startDate = rawParams.startDate ? String(rawParams.startDate) : "";
  const endDate = rawParams.endDate ? String(rawParams.endDate) : "";

  const filtered = bars
    .filter((b) => {
      const bDate = b && (b.date || b.time);
      if (!b || !bDate || typeof b.close !== "number" || b.close <= 0) return false;
      if (startDate && bDate < startDate) return false;
      if (endDate && bDate > endDate) return false;
      return true;
    })
    .map((b) => ({
      ...b,
      date: b.date || b.time,
      open: typeof b.open === "number" && b.open > 0 ? b.open : b.close,
      high: typeof b.high === "number" && b.high > 0 ? b.high : b.close,
      low: typeof b.low === "number" && b.low > 0 ? b.low : b.close,
    }));

  if (filtered.length < 30) {
    throw new Error("Filtered date range has fewer than 30 bars.");
  }

  const smaFast = computeSmaSeries(filtered, fastPeriod);
  const smaSlow = computeSmaSeries(filtered, slowPeriod);
  const feeRate = (commissionBps + slippageBps) / 10000;

  let cash = initialCapital;
  let shares = 0;
  let entryPrice = 0;
  let entryDate = "";
  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;

  const firstClose = filtered[0].close;
  const benchmarkShares = initialCapital / firstClose;

  const equityCurve = [];
  const trades = [];
  const barReturns = [];
  let prevEquity = initialCapital;

  for (let i = 0; i < filtered.length; i++) {
    const bar = filtered[i];
    const prev = i > 0 ? filtered[i - 1] : bar;

    // 1. Check stop-loss / take-profit if currently holding
    if (shares > 0) {
      let exitReason = "";
      let execPrice = bar.close;

      if (stopLossPct > 0 && bar.low <= entryPrice * (1 - stopLossPct / 100)) {
        exitReason = "stop_loss";
        execPrice = Math.min(bar.open, entryPrice * (1 - stopLossPct / 100));
      } else if (takeProfitPct > 0 && bar.high >= entryPrice * (1 + takeProfitPct / 100)) {
        exitReason = "take_profit";
        execPrice = Math.max(bar.open, entryPrice * (1 + takeProfitPct / 100));
      }

      if (exitReason) {
        const netProceeds = shares * execPrice * (1 - feeRate);
        const costBasis = shares * entryPrice * (1 + feeRate);
        const pnl = netProceeds - costBasis;
        const retPct = ((netProceeds / costBasis) - 1) * 100;
        cash += netProceeds;
        trades.push({
          entryDate,
          exitDate: bar.date,
          entryPrice: roundPrice(entryPrice),
          exitPrice: roundPrice(execPrice),
          returnPct: round2(retPct),
          pnl: round2(pnl),
          exitReason,
        });
        shares = 0;
        entryPrice = 0;
        entryDate = "";
      }
    }

    // 2. Evaluate strategy entry/exit signal
    let buySignal = false;
    let sellSignal = false;

    if (strategy === "sma_cross") {
      if (i > 0 && smaFast[i] !== null && smaSlow[i] !== null && smaFast[i - 1] !== null && smaSlow[i - 1] !== null) {
        buySignal = smaFast[i - 1] <= smaSlow[i - 1] && smaFast[i] > smaSlow[i];
        sellSignal = smaFast[i - 1] >= smaSlow[i - 1] && smaFast[i] < smaSlow[i];
      }
    } else if (strategy === "rsi_reversion") {
      if (typeof bar.rsi14 === "number") {
        buySignal = bar.rsi14 <= rsiOversold;
        sellSignal = bar.rsi14 >= rsiOverbought;
      }
    } else if (strategy === "macd_momentum") {
      if (i > 0 && typeof bar.macdHist === "number" && typeof prev.macdHist === "number") {
        buySignal = prev.macdHist <= 0 && bar.macdHist > 0;
        sellSignal = prev.macdHist >= 0 && bar.macdHist < 0;
      }
    } else if (strategy === "bb_breakout") {
      if (typeof bar.bbLower === "number" && typeof bar.bbMid === "number") {
        buySignal = bar.close < bar.bbLower;
        sellSignal = bar.close >= (bar.bbUpper ?? bar.bbMid);
      }
    } else if (strategy === "pocket_pivot") {
      if (i >= 11 && smaFast[i] !== null) {
        let maxDownVol = 0;
        for (let k = i - 10; k < i; k++) {
          if (filtered[k].close < filtered[k].open && (filtered[k].volume || 0) > maxDownVol) {
            maxDownVol = filtered[k].volume || 0;
          }
        }
        const isUpDay = bar.close > bar.open && bar.close > prev.close;
        const volExpand = (bar.volume || 0) > maxDownVol && maxDownVol > 0;
        buySignal = isUpDay && volExpand && bar.close >= smaFast[i];
        sellSignal = bar.close < smaFast[i];
      }
    } else if (strategy === "close_1630") {
      const timePart = String(bar.date || "").slice(11, 16);
      buySignal = timePart === "16:00" || timePart === "16:30";
      sellSignal = timePart === "09:30" || timePart === "10:00" || timePart === "10:30" || (timePart === "" && i > 0);
    } else {
      throw new Error(`Unsupported strategy: ${strategy}`);
    }

    if (shares === 0 && buySignal) {
      const effectivePrice = bar.close * (1 + feeRate);
      shares = cash / effectivePrice;
      entryPrice = bar.close;
      entryDate = bar.date;
      cash = 0;
    } else if (shares > 0 && sellSignal) {
      const netProceeds = shares * bar.close * (1 - feeRate);
      const costBasis = shares * entryPrice * (1 + feeRate);
      const pnl = netProceeds - costBasis;
      const retPct = ((netProceeds / costBasis) - 1) * 100;
      cash += netProceeds;
      trades.push({
        entryDate,
        exitDate: bar.date,
        entryPrice: roundPrice(entryPrice),
        exitPrice: roundPrice(bar.close),
        returnPct: round2(retPct),
        pnl: round2(pnl),
        exitReason: "signal_exit",
      });
      shares = 0;
      entryPrice = 0;
      entryDate = "";
    }

    const equity = cash + shares * bar.close;
    const benchmark = benchmarkShares * bar.close;
    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (i > 0 && prevEquity > 0) {
      barReturns.push((equity - prevEquity) / prevEquity);
    }
    prevEquity = equity;

    equityCurve.push({
      date: bar.date,
      price: bar.close,
      equity: round2(equity),
      benchmark: round2(benchmark),
      drawdownPct: round2(-ddPct),
      inPosition: shares > 0,
    });
  }

  let openPosition = null;
  if (shares > 0) {
    const lastBar = filtered[filtered.length - 1];
    const markRet = ((lastBar.close / entryPrice) - 1) * 100;
    openPosition = {
      entryDate,
      entryPrice: roundPrice(entryPrice),
      currentPrice: roundPrice(lastBar.close),
      unrealizedReturnPct: round2(markRet),
    };
  }

  const finalEquity = equityCurve[equityCurve.length - 1].equity;
  const finalBenchmark = equityCurve[equityCurve.length - 1].benchmark;
  const totalReturnPct = ((finalEquity / initialCapital) - 1) * 100;
  const benchmarkReturnPct = ((finalBenchmark / initialCapital) - 1) * 100;
  const years = Math.max(1 / barsPerYear, filtered.length / barsPerYear);
  const cagrPct = (Math.pow(finalEquity / initialCapital, 1 / years) - 1) * 100;

  let sharpeRatio = 0;
  if (barReturns.length > 5) {
    const mean = barReturns.reduce((a, b) => a + b, 0) / barReturns.length;
    const variance =
      barReturns.reduce((a, r) => a + (r - mean) ** 2, 0) / barReturns.length;
    const std = Math.sqrt(variance);
    if (std > 0) {
      sharpeRatio = (mean / std) * Math.sqrt(barsPerYear);
    }
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;
  const grossProfit = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
  const profitFactor =
    grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99.9 : 0;

  const splitIdx = Math.floor(equityCurve.length * 0.7);
  let walkForward = null;
  if (equityCurve.length >= 60 && splitIdx > 20 && splitIdx < equityCurve.length - 10) {
    const isStartEq = equityCurve[0].equity;
    const isEndEq = equityCurve[splitIdx - 1].equity;
    const oosStartEq = equityCurve[splitIdx].equity;
    const oosEndEq = equityCurve[equityCurve.length - 1].equity;
    const isReturnPct = isStartEq > 0 ? ((isEndEq / isStartEq) - 1) * 100 : 0;
    const oosReturnPct = oosStartEq > 0 ? ((oosEndEq / oosStartEq) - 1) * 100 : 0;

    const calcSharpe = (arr) => {
      if (arr.length < 5) return 0;
      const m = arr.reduce((a, b) => a + b, 0) / arr.length;
      const v = arr.reduce((a, r) => a + (r - m) ** 2, 0) / arr.length;
      const s = Math.sqrt(v);
      return s > 0 ? (m / s) * Math.sqrt(barsPerYear) : 0;
    };
    const isSharpe = calcSharpe(barReturns.slice(0, splitIdx));
    const oosSharpe = calcSharpe(barReturns.slice(splitIdx));

    walkForward = {
      splitDate: equityCurve[splitIdx].date,
      isReturnPct: round2(isReturnPct),
      oosReturnPct: round2(oosReturnPct),
      isSharpe: round2(isSharpe),
      oosSharpe: round2(oosSharpe),
    };
  }

  return {
    params: {
      strategy,
      timeframe,
      barsPerYear,
      initialCapital,
      fastPeriod,
      slowPeriod,
      rsiOversold,
      rsiOverbought,
      stopLossPct,
      takeProfitPct,
      commissionBps,
      slippageBps,
      startDate: filtered[0].date,
      endDate: filtered[filtered.length - 1].date,
      barsEvaluated: filtered.length,
    },
    metrics: {
      finalEquity: round2(finalEquity),
      finalBenchmark: round2(finalBenchmark),
      totalReturnPct: round2(totalReturnPct),
      benchmarkReturnPct: round2(benchmarkReturnPct),
      alphaPct: round2(totalReturnPct - benchmarkReturnPct),
      cagrPct: round2(cagrPct),
      maxDrawdownPct: round2(maxDrawdownPct),
      sharpeRatio: round2(sharpeRatio),
      tradeCount: trades.length,
      winRatePct: round2(winRatePct),
      profitFactor: round2(profitFactor),
    },
    walkForward,
    openPosition,
    trades: trades.slice().reverse(),
    equityCurve,
  };
}
