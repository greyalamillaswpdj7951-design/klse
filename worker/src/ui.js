/**
 * Editorial quantitative stock dashboard HTML served by Cloudflare Worker.
 */

export function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Stock Pulse · 量化行情与回测终端</title>
  <meta name="description" content="Cloudflare Worker + R2/S3 + GitHub Actions 30分钟自动更新美股指标、Antigravity AI简报与策略回测终端。" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #0c1015;
      --surface: #131922;
      --surface-elev: #19212c;
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.16);
      --text: #e6edf3;
      --muted: #8b949e;
      --up: #26a69a;
      --up-bg: rgba(38, 166, 154, 0.14);
      --down: #ef5350;
      --down-bg: rgba(239, 83, 80, 0.14);
      --amber: #f0b90b;
      --amber-bg: rgba(240, 185, 11, 0.12);
      --blue: #58a6ff;
      --mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
      --sans: 'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .shell {
      max-width: 1380px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 20px;
    }
    .brand h1 {
      margin: 0;
      font-size: 1.35rem;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .brand p {
      margin: 3px 0 0;
      color: var(--muted);
      font-size: 0.85rem;
    }
    .meta-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      font-family: var(--mono);
      font-size: 0.78rem;
      color: var(--muted);
    }
    .tag {
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .tag.regime-RISK_ON { color: var(--up); background: var(--up-bg); border-color: transparent; }
    .tag.regime-RISK_OFF { color: var(--down); background: var(--down-bg); border-color: transparent; }
    .tag.regime-NEUTRAL { color: var(--amber); background: var(--amber-bg); border-color: transparent; }

    .ticker-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
      gap: 10px;
      margin-bottom: 20px;
    }
    .ticker-card {
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      color: var(--text);
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
    }
    .ticker-card:hover {
      border-color: var(--border-strong);
      background: var(--surface-elev);
      transform: translateY(-1px);
    }
    .ticker-card.active {
      border-color: var(--amber);
      background: var(--surface-elev);
    }
    .ticker-top {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      font-family: var(--mono);
    }
    .ticker-sym { font-weight: 700; font-size: 0.96rem; }
    .ticker-chg { font-size: 0.82rem; font-weight: 600; }
    .ticker-price {
      font-family: var(--mono);
      font-size: 1.15rem;
      font-weight: 600;
      margin: 4px 0 4px;
      font-variant-numeric: tabular-nums;
    }
    .ticker-sub {
      display: flex;
      justify-content: space-between;
      font-family: var(--mono);
      font-size: 0.74rem;
      color: var(--muted);
    }
    .up { color: var(--up); }
    .down { color: var(--down); }

    .main-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(320px, 1fr);
      gap: 18px;
      margin-bottom: 20px;
    }
    @media (max-width: 1024px) {
      .main-grid { grid-template-columns: 1fr; }
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 12px;
    }
    .panel-title {
      font-size: 0.96rem;
      font-weight: 600;
      margin: 0;
    }
    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      font-family: var(--mono);
      font-size: 0.74rem;
      color: var(--muted);
    }
    .legend span::before {
      content: "";
      display: inline-block;
      width: 9px;
      height: 2px;
      vertical-align: middle;
      margin-right: 5px;
      background: currentColor;
    }
    canvas {
      width: 100%;
      display: block;
      border-radius: 8px;
      background: #0e131a;
    }
    .kpi-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(115px, 1fr));
      gap: 10px;
      margin-top: 12px;
    }
    .kpi {
      background: var(--surface-elev);
      border-radius: 8px;
      padding: 9px 11px;
    }
    .kpi-label {
      font-size: 0.72rem;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .kpi-val {
      font-family: var(--mono);
      font-size: 0.96rem;
      font-weight: 600;
      margin-top: 2px;
      font-variant-numeric: tabular-nums;
    }

    .brief-headline {
      font-size: 1rem;
      font-weight: 600;
      margin: 0 0 6px;
    }
    .brief-summary {
      font-size: 0.87rem;
      color: #c9d1d9;
      margin: 0 0 12px;
    }
    .brief-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 335px;
      overflow-y: auto;
      padding-right: 4px;
    }
    .brief-item {
      background: var(--surface-elev);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 0.82rem;
    }
    .brief-item-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-family: var(--mono);
      margin-bottom: 4px;
    }
    .bias-badge {
      font-size: 0.72rem;
      padding: 2px 7px;
      border-radius: 4px;
      font-weight: 600;
    }
    .bias-BULLISH { color: var(--up); background: var(--up-bg); }
    .bias-BEARISH { color: var(--down); background: var(--down-bg); }
    .bias-NEUTRAL { color: var(--amber); background: var(--amber-bg); }

    .backtest-controls {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
      align-items: end;
    }
    .field label {
      display: block;
      font-size: 0.74rem;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .field select, .field input {
      width: 100%;
      background: var(--surface-elev);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 7px;
      padding: 8px 10px;
      font-family: var(--mono);
      font-size: 0.83rem;
      outline: none;
    }
    .field select:focus, .field input:focus {
      border-color: var(--amber);
    }
    .btn-primary {
      background: var(--amber);
      color: #11161d;
      border: none;
      border-radius: 7px;
      padding: 9px 16px;
      font-weight: 700;
      font-size: 0.85rem;
      cursor: pointer;
      transition: filter 0.15s ease;
      height: 36px;
    }
    .btn-primary:hover { filter: brightness(1.08); }
    .btn-primary:disabled { opacity: 0.6; cursor: wait; }

    .table-wrap {
      margin-top: 14px;
      max-height: 240px;
      overflow: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--mono);
      font-size: 0.78rem;
      font-variant-numeric: tabular-nums;
    }
    th, td {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      text-align: right;
      white-space: nowrap;
    }
    th:first-child, td:first-child, th:nth-child(2), td:nth-child(2) { text-align: left; }
    th {
      background: var(--surface-elev);
      color: var(--muted);
      position: sticky;
      top: 0;
      font-weight: 500;
    }
    .status-note {
      font-family: var(--mono);
      font-size: 0.78rem;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="brand">
        <h1>Stock Pulse 量化监控与策略回测终端</h1>
        <p>GitHub Actions 每 30 分钟抓取清洗 · Antigravity SDK 结构化研判 · S3/R2 对象存储 · Cloudflare Worker 边缘回测</p>
      </div>
      <div class="meta-strip">
        <span class="tag" id="storageTag">存储源: 加载中...</span>
        <span class="tag" id="updatedTag">更新时间: --</span>
        <span class="tag" id="regimeTag">市场状态: --</span>
      </div>
    </header>

    <section class="ticker-strip" id="tickerStrip" aria-label="关注标的"></section>

    <section class="main-grid">
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title" id="chartTitle">价格与技术指标</h2>
          <div class="legend">
            <span style="color:#e6edf3">Close</span>
            <span style="color:#f0b90b">SMA20</span>
            <span style="color:#58a6ff">SMA50</span>
            <span style="color:rgba(139,148,158,0.7)">Bollinger</span>
          </div>
        </div>
        <canvas id="priceCanvas" height="300"></canvas>
        <div class="kpi-row" id="indicatorKpis"></div>
      </div>

      <aside class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Antigravity AI 市场简报</h2>
          <span class="status-note" id="agentSource">--</span>
        </div>
        <p class="brief-headline" id="briefHeadline">加载中...</p>
        <p class="brief-summary" id="briefSummary"></p>
        <div class="brief-list" id="briefList"></div>
      </aside>
    </section>

    <section class="panel" aria-label="策略回测实验室">
      <div class="panel-head">
        <h2 class="panel-title">Backtest 策略回测实验室（Worker 实时计算 / 含手续费与滑点）</h2>
        <span class="status-note" id="btStatus">就绪</span>
      </div>

      <div class="backtest-controls">
        <div class="field">
          <label for="btSymbol">回测标的</label>
          <select id="btSymbol"></select>
        </div>
        <div class="field">
          <label for="btStrategy">交易策略</label>
          <select id="btStrategy">
            <option value="sma_cross">SMA 均线趋势交叉</option>
            <option value="rsi_reversion">RSI 均值回归</option>
            <option value="macd_momentum">MACD 动量柱反转</option>
            <option value="bb_breakout">布林带均值回归</option>
          </select>
        </div>
        <div class="field">
          <label for="btCapital">初始资金 (\$)</label>
          <input id="btCapital" type="number" value="10000" min="100" step="1000" />
        </div>
        <div class="field" id="wrapFast">
          <label for="btFast">快线周期 (SMA)</label>
          <input id="btFast" type="number" value="20" min="2" max="100" />
        </div>
        <div class="field" id="wrapSlow">
          <label for="btSlow">慢线周期 (SMA)</label>
          <input id="btSlow" type="number" value="50" min="5" max="250" />
        </div>
        <div class="field" id="wrapRsiLow" style="display:none">
          <label for="btRsiLow">RSI 超卖买入</label>
          <input id="btRsiLow" type="number" value="35" min="5" max="49" />
        </div>
        <div class="field" id="wrapRsiHigh" style="display:none">
          <label for="btRsiHigh">RSI 超买卖出</label>
          <input id="btRsiHigh" type="number" value="70" min="51" max="95" />
        </div>
        <div class="field">
          <label for="btStopLoss">止损 % (0=关闭)</label>
          <input id="btStopLoss" type="number" value="6" min="0" max="50" step="0.5" />
        </div>
        <div class="field">
          <label for="btTakeProfit">止盈 % (0=关闭)</label>
          <input id="btTakeProfit" type="number" value="0" min="0" max="200" step="1" />
        </div>
        <div class="field">
          <label for="btFees">双边滑点+佣金 (bps)</label>
          <input id="btFees" type="number" value="10" min="0" max="100" />
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn-primary" id="runBtBtn" type="button">运行回测</button>
          <button class="btn-primary" id="saveBtBtn" type="button" style="background:var(--surface-elev);color:var(--text);border:1px solid var(--border-strong)">存档到 D1</button>
        </div>
      </div>

      <div class="panel-head" style="margin-bottom:8px">
        <span class="status-note">净值曲线对比（实线：策略净值 · 虚线：买入持有基准）</span>
        <div class="legend">
          <span style="color:#26a69a">Strategy Equity</span>
          <span style="color:#8b949e">Buy & Hold</span>
        </div>
      </div>
      <canvas id="equityCanvas" height="260"></canvas>

      <div class="kpi-row" id="btMetrics"></div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>入场日期</th>
              <th>出场日期</th>
              <th>入场价</th>
              <th>出场价</th>
              <th>触发原因</th>
              <th>收益率</th>
              <th>盈亏 (\$)</th>
            </tr>
          </thead>
          <tbody id="tradeBody"></tbody>
        </table>
      </div>

      <div style="margin-top:16px">
        <div class="panel-head" style="margin-bottom:8px">
          <span class="status-note">D1 已存档回测记录（SQL 持久化）</span>
          <span class="status-note" id="savedRunsCount">--</span>
        </div>
        <div class="table-wrap" style="max-height:170px">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>标的</th>
                <th>策略</th>
                <th>收益</th>
                <th>Alpha</th>
                <th>最大回撤</th>
                <th>Sharpe</th>
              </tr>
            </thead>
            <tbody id="savedRunsBody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </div>

  <script>
    const state = {
      latest: null,
      selectedSymbol: "SPY",
      tickerCache: {},
    };

    function fmtNum(v, digits = 2) {
      return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "--";
    }

    function fmtPct(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return "--";
      return (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
    }

    function setupCanvas(canvas, heightCss) {
      const dpr = window.devicePixelRatio || 1;
      const widthCss = canvas.clientWidth || 800;
      canvas.width = Math.floor(widthCss * dpr);
      canvas.height = Math.floor(heightCss * dpr);
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, widthCss, heightCss);
      return { ctx, w: widthCss, h: heightCss };
    }

    function drawPriceChart(tickerData) {
      const canvas = document.getElementById("priceCanvas");
      const { ctx, w, h } = setupCanvas(canvas, 300);
      const bars = (tickerData.bars || []).slice(-140);
      if (!bars.length) return;

      const pad = { top: 18, right: 62, bottom: 26, left: 14 };
      const cw = w - pad.left - pad.right;
      const ch = h - pad.top - pad.bottom;

      const vals = [];
      for (const b of bars) {
        vals.push(b.low, b.high);
        if (b.bbUpper) vals.push(b.bbUpper);
        if (b.bbLower) vals.push(b.bbLower);
      }
      const minV = Math.min(...vals) * 0.992;
      const maxV = Math.max(...vals) * 1.008;
      const span = Math.max(1e-6, maxV - minV);
      const xOf = (i) => pad.left + (i / Math.max(1, bars.length - 1)) * cw;
      const yOf = (v) => pad.top + (1 - (v - minV) / span) * ch;

      // Grid lines & right axis labels
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.fillStyle = "#8b949e";
      ctx.font = "11px JetBrains Mono, monospace";
      ctx.lineWidth = 1;
      for (let g = 0; g <= 4; g++) {
        const y = pad.top + (g / 4) * ch;
        const val = maxV - (g / 4) * span;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();
        ctx.fillText(val.toFixed(1), w - pad.right + 8, y + 4);
      }

      // Bollinger Band subtle envelope
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i].bbUpper == null) continue;
        const x = xOf(i), y = yOf(bars[i].bbUpper);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      for (let i = bars.length - 1; i >= 0; i--) {
        if (bars[i].bbLower == null) continue;
        ctx.lineTo(xOf(i), yOf(bars[i].bbLower));
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(139,148,158,0.08)";
      ctx.fill();

      function drawLine(getter, color, width = 1.6) {
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        let on = false;
        for (let i = 0; i < bars.length; i++) {
          const v = getter(bars[i]);
          if (v == null) continue;
          const x = xOf(i), y = yOf(v);
          if (!on) { ctx.moveTo(x, y); on = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }

      drawLine((b) => b.sma50, "#58a6ff", 1.4);
      drawLine((b) => b.sma20, "#f0b90b", 1.5);
      drawLine((b) => b.close, "#e6edf3", 2.0);

      // X-axis date ticks
      ctx.fillStyle = "#8b949e";
      const ticks = [0, Math.floor(bars.length / 2), bars.length - 1];
      for (const idx of ticks) {
        const x = Math.min(w - pad.right - 64, Math.max(pad.left, xOf(idx) - 28));
        ctx.fillText(bars[idx].date, x, h - 7);
      }
    }

    function drawEquityChart(curve) {
      const canvas = document.getElementById("equityCanvas");
      const { ctx, w, h } = setupCanvas(canvas, 260);
      if (!curve || !curve.length) return;

      const pad = { top: 16, right: 72, bottom: 26, left: 14 };
      const cw = w - pad.left - pad.right;
      const ch = h - pad.top - pad.bottom;

      const vals = curve.flatMap((p) => [p.equity, p.benchmark]);
      const minV = Math.min(...vals) * 0.985;
      const maxV = Math.max(...vals) * 1.015;
      const span = Math.max(1e-6, maxV - minV);
      const xOf = (i) => pad.left + (i / Math.max(1, curve.length - 1)) * cw;
      const yOf = (v) => pad.top + (1 - (v - minV) / span) * ch;

      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.fillStyle = "#8b949e";
      ctx.font = "11px JetBrains Mono, monospace";
      for (let g = 0; g <= 4; g++) {
        const y = pad.top + (g / 4) * ch;
        const val = maxV - (g / 4) * span;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();
        ctx.fillText("$" + Math.round(val), w - pad.right + 6, y + 4);
      }

      // Benchmark dashed line
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.strokeStyle = "#8b949e";
      ctx.lineWidth = 1.5;
      curve.forEach((p, i) => {
        const x = xOf(i), y = yOf(p.benchmark);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();

      // Strategy equity solid line
      const finalOutperform = curve[curve.length - 1].equity >= curve[0].equity;
      ctx.beginPath();
      ctx.strokeStyle = finalOutperform ? "#26a69a" : "#ef5350";
      ctx.lineWidth = 2.2;
      curve.forEach((p, i) => {
        const x = xOf(i), y = yOf(p.equity);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ctx.fillStyle = "#8b949e";
      const ticks = [0, Math.floor(curve.length / 2), curve.length - 1];
      for (const idx of ticks) {
        const x = Math.min(w - pad.right - 64, Math.max(pad.left, xOf(idx) - 28));
        ctx.fillText(curve[idx].date, x, h - 7);
      }
    }

    function renderTickerStrip() {
      const strip = document.getElementById("tickerStrip");
      const sel = document.getElementById("btSymbol");
      strip.innerHTML = "";
      sel.innerHTML = "";

      for (const s of state.latest.summaries) {
        const up = s.changePct1d >= 0;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ticker-card" + (s.symbol === state.selectedSymbol ? " active" : "");
        btn.innerHTML = \`
          <div class="ticker-top">
            <span class="ticker-sym">\${s.symbol}</span>
            <span class="ticker-chg \${up ? "up" : "down"}">\${fmtPct(s.changePct1d)}</span>
          </div>
          <div class="ticker-price">$\${fmtNum(s.close)}</div>
          <div class="ticker-sub">
            <span>RSI \${fmtNum(s.rsi14, 1)}</span>
            <span>\${s.trend}</span>
          </div>
        \`;
        btn.onclick = () => selectSymbol(s.symbol);
        strip.appendChild(btn);

        const opt = document.createElement("option");
        opt.value = s.symbol;
        opt.textContent = s.symbol;
        if (s.symbol === state.selectedSymbol) opt.selected = true;
        sel.appendChild(opt);
      }
    }

    function renderAgentBrief() {
      const brief = state.latest.agentBrief || {};
      const regime = brief.market_regime || "NEUTRAL";
      const regimeEl = document.getElementById("regimeTag");
      regimeEl.textContent = "市场状态: " + regime;
      regimeEl.className = "tag regime-" + regime;

      document.getElementById("agentSource").textContent = brief.generatedBy || "--";
      document.getElementById("briefHeadline").textContent = brief.headline_zh || "暂无简报";
      document.getElementById("briefSummary").textContent = brief.summary_zh || "";

      const list = document.getElementById("briefList");
      list.innerHTML = "";
      for (const item of brief.watchlist_notes || []) {
        const div = document.createElement("div");
        div.className = "brief-item";
        div.innerHTML = \`
          <div class="brief-item-head">
            <strong>\${item.symbol} · 置信度 \${item.confidence}%</strong>
            <span class="bias-badge bias-\${item.bias}">\${item.bias}</span>
          </div>
          <div style="color:#8b949e;font-family:var(--mono);font-size:0.74rem;margin-bottom:4px">\${item.key_levels}</div>
          <div>\${item.rationale_zh}</div>
          <div style="color:#8b949e;margin-top:3px">风险: \${item.risk_note_zh}</div>
        \`;
        list.appendChild(div);
      }
    }

    function renderIndicatorKpis(summary) {
      const wrap = document.getElementById("indicatorKpis");
      const items = [
        ["最新收盘", "$" + fmtNum(summary.close), ""],
        ["20日动量", fmtPct(summary.changePct20d), summary.changePct20d >= 0 ? "up" : "down"],
        ["RSI (14)", fmtNum(summary.rsi14, 1), summary.rsi14 > 70 ? "down" : summary.rsi14 < 30 ? "up" : ""],
        ["MACD 柱", fmtNum(summary.macdHist, 3), (summary.macdHist || 0) >= 0 ? "up" : "down"],
        ["ATR (14)", "$" + fmtNum(summary.atr14, 2), ""],
        ["20日年化波动", fmtNum(summary.vol20dAnn, 1) + "%", ""],
      ];
      wrap.innerHTML = items.map(([k, v, cls]) => \`
        <div class="kpi">
          <div class="kpi-label">\${k}</div>
          <div class="kpi-val \${cls}">\${v}</div>
        </div>
      \`).join("");
    }

    async function selectSymbol(symbol) {
      state.selectedSymbol = symbol;
      renderTickerStrip();
      document.getElementById("btSymbol").value = symbol;

      if (!state.tickerCache[symbol]) {
        const res = await fetch("/api/ticker/" + encodeURIComponent(symbol));
        state.tickerCache[symbol] = await res.json();
      }
      const data = state.tickerCache[symbol];
      document.getElementById("chartTitle").textContent =
        symbol + " · 近140日趋势与布林带 (" + data.summary.source + ")";
      drawPriceChart(data);
      renderIndicatorKpis(data.summary);
      await executeBacktest();
    }

    function toggleStrategyInputs() {
      const st = document.getElementById("btStrategy").value;
      const isSma = st === "sma_cross";
      const isRsi = st === "rsi_reversion";
      document.getElementById("wrapFast").style.display = isSma ? "" : "none";
      document.getElementById("wrapSlow").style.display = isSma ? "" : "none";
      document.getElementById("wrapRsiLow").style.display = isRsi ? "" : "none";
      document.getElementById("wrapRsiHigh").style.display = isRsi ? "" : "none";
    }

    async function loadSavedRuns() {
      try {
        const res = await fetch("/api/backtests");
        const data = await res.json();
        const runs = data.runs || [];
        document.getElementById("savedRunsCount").textContent = runs.length + " 条记录";
        const body = document.getElementById("savedRunsBody");
        if (!runs.length) {
          body.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#8b949e">暂无存档记录（点击上方「存档到 D1」保存）</td></tr>';
          return;
        }
        body.innerHTML = runs.map((r) => \`
          <tr>
            <td>\${new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}</td>
            <td>\${r.symbol}</td>
            <td>\${r.strategy}</td>
            <td class="\${r.metrics.totalReturnPct >= 0 ? "up" : "down"}">\${fmtPct(r.metrics.totalReturnPct)}</td>
            <td class="\${r.metrics.alphaPct >= 0 ? "up" : "down"}">\${fmtPct(r.metrics.alphaPct)}</td>
            <td class="down">-\${fmtNum(r.metrics.maxDrawdownPct)}%</td>
            <td>\${fmtNum(r.metrics.sharpeRatio, 2)}</td>
          </tr>
        \`).join("");
      } catch {}
    }

    async function executeBacktest(saveToD1 = false) {
      const btn = document.getElementById("runBtBtn");
      const saveBtn = document.getElementById("saveBtBtn");
      const status = document.getElementById("btStatus");
      btn.disabled = true;
      saveBtn.disabled = true;
      status.textContent = saveToD1 ? "计算并写入 D1 中..." : "Worker 边缘计算中...";

      try {
        const payload = {
          symbol: document.getElementById("btSymbol").value,
          strategy: document.getElementById("btStrategy").value,
          initialCapital: Number(document.getElementById("btCapital").value),
          fastPeriod: Number(document.getElementById("btFast").value),
          slowPeriod: Number(document.getElementById("btSlow").value),
          rsiOversold: Number(document.getElementById("btRsiLow").value),
          rsiOverbought: Number(document.getElementById("btRsiHigh").value),
          stopLossPct: Number(document.getElementById("btStopLoss").value),
          takeProfitPct: Number(document.getElementById("btTakeProfit").value),
          commissionBps: Number(document.getElementById("btFees").value) / 2,
          slippageBps: Number(document.getElementById("btFees").value) / 2,
          save: Boolean(saveToD1),
        };

        const res = await fetch("/api/backtest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Backtest failed");

        drawEquityChart(data.equityCurve);
        const m = data.metrics;
        const metricCards = [
          ["期末净值", "$" + fmtNum(m.finalEquity), m.totalReturnPct >= 0 ? "up" : "down"],
          ["策略总收益", fmtPct(m.totalReturnPct), m.totalReturnPct >= 0 ? "up" : "down"],
          ["买入持有收益", fmtPct(m.benchmarkReturnPct), m.benchmarkReturnPct >= 0 ? "up" : "down"],
          ["超额 Alpha", fmtPct(m.alphaPct), m.alphaPct >= 0 ? "up" : "down"],
          ["年化 CAGR", fmtPct(m.cagrPct), m.cagrPct >= 0 ? "up" : "down"],
          ["最大回撤", "-" + fmtNum(m.maxDrawdownPct) + "%", "down"],
          ["Sharpe 比率", fmtNum(m.sharpeRatio, 2), m.sharpeRatio >= 1 ? "up" : ""],
          ["交易数 / 胜率", m.tradeCount + " / " + fmtNum(m.winRatePct, 0) + "%", ""],
        ];
        document.getElementById("btMetrics").innerHTML = metricCards.map(([k, v, cls]) => \`
          <div class="kpi">
            <div class="kpi-label">\${k}</div>
            <div class="kpi-val \${cls}">\${v}</div>
          </div>
        \`).join("");

        const tbody = document.getElementById("tradeBody");
        if (!data.trades.length) {
          tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#8b949e">当前参数区间无已平仓交易</td></tr>';
        } else {
          tbody.innerHTML = data.trades.map((t) => \`
            <tr>
              <td>\${t.entryDate}</td>
              <td>\${t.exitDate}</td>
              <td>$\${fmtNum(t.entryPrice)}</td>
              <td>$\${fmtNum(t.exitPrice)}</td>
              <td>\${t.exitReason}</td>
              <td class="\${t.returnPct >= 0 ? "up" : "down"}">\${fmtPct(t.returnPct)}</td>
              <td class="\${t.pnl >= 0 ? "up" : "down"}">\${t.pnl >= 0 ? "+" : ""}\${fmtNum(t.pnl)}</td>
            </tr>
          \`).join("");
        }

        const openNote = data.openPosition
          ? \` · 持仓中(浮盈 \${fmtPct(data.openPosition.unrealizedReturnPct)})\`
          : "";
        const savedNote = data.savedAt ? " · 已存档至 D1" : "";
        status.textContent = \`完成 (\${data.params.startDate} ~ \${data.params.endDate}, \${data.params.barsEvaluated} bars\${openNote}\${savedNote})\`;
        if (data.savedAt) await loadSavedRuns();
      } catch (err) {
        status.textContent = "错误: " + err.message;
      } finally {
        btn.disabled = false;
        saveBtn.disabled = false;
      }
    }

    async function init() {
      const res = await fetch("/api/latest");
      const data = await res.json();
      state.latest = data;
      if (data.symbols && data.symbols.length) {
        state.selectedSymbol = data.symbols[0];
      }
      document.getElementById("storageTag").textContent = "存储源: " + (data.storageSource || "seed");
      document.getElementById("updatedTag").textContent =
        "更新时间: " + new Date(data.updatedAt).toLocaleString("zh-CN", { hour12: false });

      renderAgentBrief();
      await selectSymbol(state.selectedSymbol);
      await loadSavedRuns();
    }

    document.getElementById("btStrategy").addEventListener("change", () => {
      toggleStrategyInputs();
      executeBacktest(false);
    });
    document.getElementById("btSymbol").addEventListener("change", (e) => selectSymbol(e.target.value));
    document.getElementById("runBtBtn").addEventListener("click", () => executeBacktest(false));
    document.getElementById("saveBtBtn").addEventListener("click", () => executeBacktest(true));
    window.addEventListener("resize", () => {
      const td = state.tickerCache[state.selectedSymbol];
      if (td) drawPriceChart(td);
    });

    toggleStrategyInputs();
    init();
  </script>
</body>
</html>`;
}
