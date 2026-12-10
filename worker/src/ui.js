/**
 * Editorial quantitative KLSE & multi-timeframe stock/warrant dashboard HTML served by Cloudflare Worker.
 */

export function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>KLSE Pulse · 马股与权证量化看板及多周期回测终端</title>
  <meta name="description" content="Cloudflare Worker + D1 + GitHub Actions 30分钟自动更新马股指标、Antigravity AI简报、KLSE UDF 多周期与权证策略回测终端。" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <script src="https://unpkg.com/lightweight-charts@4.2.1/dist/lightweight-charts.standalone.production.js" onerror="var s=document.createElement('script');s.src='https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.1/dist/lightweight-charts.standalone.production.js';document.head.appendChild(s);"></script>
  <style>
    :root {
      color-scheme: dark;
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
    *::-webkit-scrollbar { width: 7px; height: 7px; }
    *::-webkit-scrollbar-track { background: transparent; }
    *::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.16); border-radius: 4px; }
    *::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.28); }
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
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .brand h1 {
      margin: 0;
      font-size: 1.32rem;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .brand p {
      margin: 3px 0 0;
      color: var(--muted);
      font-size: 0.84rem;
    }
    .meta-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-family: var(--mono);
      font-size: 0.76rem;
      color: var(--muted);
    }
    .tag {
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--surface);
      border: 1px solid var(--border);
      white-space: nowrap;
    }
    .tag.regime-RISK_ON { color: var(--up); background: var(--up-bg); border-color: transparent; }
    .tag.regime-RISK_OFF { color: var(--down); background: var(--down-bg); border-color: transparent; }
    .tag.regime-NEUTRAL { color: var(--amber); background: var(--amber-bg); border-color: transparent; }

    .toolbar-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }
    .search-wrap {
      position: relative;
      flex: 1 1 340px;
      max-width: 520px;
    }
    .search-input {
      width: 100%;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      color: var(--text);
      border-radius: 8px;
      padding: 8px 12px;
      font-family: var(--mono);
      font-size: 0.82rem;
      outline: none;
    }
    .search-input:focus { border-color: var(--amber); }
    .search-dropdown {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      right: 0;
      z-index: 40;
      background: var(--surface-elev);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      max-height: 280px;
      overflow-y: auto;
      display: none;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
    }
    .search-dropdown.open { display: block; }
    .search-opt {
      width: 100%;
      text-align: left;
      background: transparent;
      border: none;
      border-bottom: 1px solid var(--border);
      color: var(--text);
      padding: 8px 12px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-family: var(--mono);
      font-size: 0.78rem;
    }
    .search-opt:last-child { border-bottom: none; }
    .search-opt:hover { background: rgba(255, 255, 255, 0.05); }
    .search-sub {
      color: var(--muted);
      font-size: 0.72rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .screener-inline {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-family: var(--mono);
      font-size: 0.76rem;
    }
    .screener-inline select, .screener-inline input {
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 6px;
      padding: 6px 8px;
      font-family: var(--mono);
      font-size: 0.76rem;
    }
    .btn-ghost {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 6px 11px;
      font-family: var(--mono);
      font-size: 0.76rem;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn-ghost:hover { border-color: var(--amber); color: var(--amber); }

    .screener-hits {
      display: none;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 16px;
      padding: 12px 14px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 10px;
      font-family: var(--mono);
      font-size: 0.75rem;
    }
    .screener-hits.open { display: flex; }
    .scr-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .scr-presets {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .preset-btn {
      background: var(--surface-elev);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 999px;
      padding: 4px 10px;
      cursor: pointer;
      font-family: var(--mono);
      font-size: 0.72rem;
      white-space: nowrap;
    }
    .preset-btn:hover { border-color: var(--amber); color: var(--amber); }
    .scr-table-wrap {
      max-height: 330px;
      overflow: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .scr-row { cursor: pointer; }
    .scr-row:hover { background: rgba(240, 185, 11, 0.08); }
    .hit-pill {
      background: var(--surface-elev);
      border: 1px solid var(--border-strong);
      color: var(--text);
      border-radius: 6px;
      padding: 3px 9px;
      cursor: pointer;
      font-family: var(--mono);
      font-size: 0.74rem;
    }
    .hit-pill:hover { border-color: var(--amber); }

    .ticker-strip {
      display: grid;
      grid-template-columns: repeat(7, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 18px;
    }
    @media (max-width: 1200px) {
      .ticker-strip { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    @media (max-width: 720px) {
      .ticker-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .ticker-card {
      text-align: left;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 12px;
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
      gap: 6px;
      font-family: var(--mono);
    }
    .ticker-sym { font-weight: 700; font-size: 0.92rem; white-space: nowrap; }
    .ticker-name {
      font-family: var(--mono);
      font-size: 0.71rem;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-top: 1px;
    }
    .ticker-chg { font-size: 0.78rem; font-weight: 600; white-space: nowrap; }
    .ticker-price {
      font-family: var(--mono);
      font-size: 1.08rem;
      font-weight: 600;
      margin: 4px 0 3px;
      font-variant-numeric: tabular-nums;
    }
    .ticker-sub {
      display: flex;
      justify-content: space-between;
      gap: 4px;
      font-family: var(--mono);
      font-size: 0.7rem;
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
    .tf-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-bottom: 10px;
    }
    .tf-btn {
      background: var(--surface-elev);
      border: 1px solid var(--border);
      color: var(--muted);
      border-radius: 5px;
      padding: 3px 9px;
      font-family: var(--mono);
      font-size: 0.73rem;
      cursor: pointer;
    }
    .tf-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .tf-btn.active {
      background: var(--amber-bg);
      color: var(--amber);
      border-color: var(--amber);
      font-weight: 600;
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
    .lwc-wrap {
      position: relative;
      width: 100%;
      border-radius: 8px;
      overflow: hidden;
      background: #0e131a;
      border: 1px solid rgba(255, 255, 255, 0.06);
    }
    .lwc-box {
      width: 100%;
      display: block;
    }
    .lwc-ohlc {
      position: absolute;
      top: 8px;
      left: 10px;
      z-index: 6;
      pointer-events: none;
      font-family: var(--mono);
      font-size: 0.72rem;
      color: #c9d1d9;
      background: rgba(12, 16, 21, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 3px 8px;
      border-radius: 5px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      max-width: calc(100% - 88px);
    }
    .lwc-empty {
      position: absolute;
      inset: 0;
      display: none;
      align-items: center;
      justify-content: center;
      font-family: var(--mono);
      font-size: 0.78rem;
      color: var(--muted);
      z-index: 5;
      pointer-events: none;
    }
    .kpi-row {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 10px;
      margin-top: 12px;
    }
    @media (max-width: 1080px) {
      .kpi-row { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
    @media (max-width: 600px) {
      .kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .bt-kpis {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    @media (max-width: 720px) {
      .bt-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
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
      font-size: 0.94rem;
      font-weight: 600;
      margin-top: 2px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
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
      max-height: 365px;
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
      grid-template-columns: repeat(auto-fit, minmax(176px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
      align-items: end;
    }
    .field label {
      display: block;
      font-size: 0.74rem;
      color: var(--muted);
      margin-bottom: 4px;
      white-space: nowrap;
    }
    .field select, .field input {
      width: 100%;
      background: var(--surface-elev);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 7px;
      padding: 8px 10px;
      font-family: var(--mono);
      font-size: 0.82rem;
      outline: none;
    }
    .field select:focus, .field input:focus {
      border-color: var(--amber);
    }
    .bt-actions {
      display: flex;
      gap: 8px;
      align-items: center;
      grid-column: span 2;
    }
    @media (max-width: 520px) {
      .bt-actions { grid-column: 1 / -1; }
    }
    .btn-primary {
      background: var(--amber);
      color: #11161d;
      border: none;
      border-radius: 7px;
      padding: 0 14px;
      font-weight: 700;
      font-size: 0.83rem;
      cursor: pointer;
      transition: filter 0.15s ease;
      height: 36px;
      white-space: nowrap;
      flex: 1 1 auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .btn-primary:hover { filter: brightness(1.08); }
    .btn-primary:disabled { opacity: 0.6; cursor: wait; }

    .tw-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
    }
    .tw-tab {
      background: var(--surface-elev);
      border: 1px solid var(--border);
      color: var(--muted);
      border-radius: 6px;
      padding: 5px 12px;
      font-family: var(--mono);
      font-size: 0.76rem;
      cursor: pointer;
    }
    .tw-tab:hover { color: var(--text); border-color: var(--border-strong); }
    .tw-tab.active {
      background: var(--amber-bg);
      color: var(--amber);
      border-color: var(--amber);
      font-weight: 600;
    }
    .tw-pane { display: none; }
    .tw-pane.active { display: block; }
    .tw-split {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(280px, 1fr);
      gap: 14px;
      margin-top: 12px;
    }
    @media (max-width: 960px) {
      .tw-split { grid-template-columns: 1fr; }
    }
    .swot-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-top: 10px;
    }
    @media (max-width: 720px) {
      .swot-grid { grid-template-columns: 1fr; }
    }
    .swot-box {
      background: var(--surface-elev);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 0.8rem;
    }
    .swot-box h4 {
      margin: 0 0 6px;
      font-size: 0.78rem;
      font-family: var(--mono);
      text-transform: uppercase;
    }
    .swot-box ul {
      margin: 0;
      padding-left: 16px;
      color: #c9d1d9;
    }
    .swot-box li { margin-bottom: 3px; }
    .mini-badge {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      font-family: var(--mono);
      font-size: 0.7rem;
      font-weight: 600;
    }
    .mini-badge.up { background: var(--up-bg); color: var(--up); }
    .mini-badge.down { background: var(--down-bg); color: var(--down); }
    .mini-badge.warn { background: var(--amber-bg); color: var(--amber); }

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
      font-size: 0.77rem;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="brand">
        <h1>KLSE Pulse · 马股与权证量化看板及多周期回测终端</h1>
        <p>Cloudflare D1 全市场库 (1,410 只马股 · 20年日线 + 2年30分钟 + L2机构大单) · TradeWizard 免 Token 透视 · KLSE UDF 权证实时代理</p>
      </div>
      <div class="meta-strip">
        <button class="tag" id="watchToggleBtn" type="button" style="cursor:pointer;background:var(--surface-elev);color:var(--amber);border-color:var(--border-strong)" title="加入/移出 D1 自选股">☆ 关注自选</button>
        <button class="tag" id="alertsBtn" type="button" style="cursor:pointer;background:var(--surface-elev);color:var(--text);border-color:var(--border-strong)" title="查看盘后异动预警">🔔 预警 (0)</button>
        <span class="tag" id="d1HealthTag">D1: --</span>
        <span class="tag" id="storageTag">存储源: 加载中...</span>
        <span class="tag" id="updatedTag">更新时间: --</span>
        <span class="tag" id="regimeTag">市场状态: --</span>
      </div>
    </header>
    <div id="alertsDrawer" class="screener-hits" style="margin-bottom:12px">
      <div class="scr-head">
        <span style="color:var(--amber);font-weight:600">🔔 KLSE 盘后异动雷达 (D1 alert_logs)</span>
        <button id="alertsCloseBtn" type="button" class="btn-ghost" style="padding:3px 9px;font-size:0.72rem">收起</button>
      </div>
      <div id="alertsList" style="padding:8px 12px;font-size:0.8rem;display:grid;gap:6px"></div>
    </div>

    <div class="toolbar-row">
      <div class="search-wrap">
        <input
          id="klseSearchInput"
          class="search-input"
          type="search"
          placeholder="搜索全马股票 / 权证 / ETF（如 1155、MAYBANK、11551L、5102WB、INARI）"
          autocomplete="off"
        />
        <div id="klseSearchDropdown" class="search-dropdown"></div>
      </div>

      <div class="screener-inline">
        <span style="color:var(--muted)">全马 SQL 选股:</span>
        <select id="scrMarket" title="板块 Market">
          <option value="ALL">全部板块</option>
          <option value="MAIN">MAIN 主板</option>
          <option value="ACE">ACE 创业板</option>
          <option value="REIT">REIT</option>
          <option value="ETF">ETF</option>
        </select>
        <select id="scrSyariah" title="清真状态">
          <option value="">清真不限</option>
          <option value="1">🕌 Syariah 清真</option>
          <option value="0">非清真</option>
        </select>
        <select id="scrTrend" title="均线趋势">
          <option value="">全部趋势</option>
          <option value="UPTREND">UPTREND 多头</option>
          <option value="CONSOLIDATION">CONSOLIDATION 震荡</option>
          <option value="DOWNTREND">DOWNTREND 空头</option>
        </select>
        <select id="scrL2" title="TradeWizard L2 主力筛选">
          <option value="">L2 状态不限</option>
          <option value="PURE_BUY">💎 纯抢筹 (Pure Buy)</option>
          <option value="NO_TRAP">🛡️ 排除诱多/对倒</option>
          <option value="HAS_L2">仅看有 L2 大单</option>
          <option value="DUMP_TRAP">🚨 诱多出货避雷</option>
          <option value="WASH">⚠️ 对倒异动</option>
        </select>
        <select id="scrStage" title="S1-S4 趋势阶段">
          <option value="">阶段不限</option>
          <option value="S2,S3">S2/S3 主升+回踩</option>
          <option value="S2">S2 吸筹主升</option>
          <option value="S3">S3 上升回踩</option>
          <option value="S1">S1 震荡纠结</option>
          <option value="S4">S4 空头规避</option>
        </select>
        <select id="scrMinC" title="C1-C6 连续吸筹">
          <option value="">C系列不限</option>
          <option value="2">C ≥ 2</option>
          <option value="3">C ≥ 3</option>
          <option value="4">C ≥ 4</option>
          <option value="5">C ≥ 5</option>
        </select>
        <input id="scrMinPrice" type="number" placeholder="价≥RM" min="0" max="200" step="0.05" style="width:68px" title="最小股价 RM (建议 ≥0.20 避开仙股跳空)" />
        <input id="scrMaxFloatPct" type="number" placeholder="流通≤%" min="1" max="100" step="5" style="width:74px" title="最大自由流通盘占比 %" />
        <input id="scrMaxRsi" type="number" value="100" min="5" max="100" style="width:66px" title="最大 RSI14 (100=不限)" />
        <input id="scrMaxPe" type="number" placeholder="PE≤" min="1" max="500" style="width:66px" title="最大本益比 PE" />
        <input id="scrMinDy" type="number" placeholder="DY≥%" min="0" max="50" step="0.5" style="width:68px" title="最小股息率 DY%" />
        <input id="scrMinRoe" type="number" placeholder="ROE≥%" min="-50" max="200" step="1" style="width:72px" title="最小 ROE%" />
        <select id="scrSort" title="排序字段">
          <option value="smart_net">L2 净流↓</option>
          <option value="c_count_desc">C系列吸筹↓</option>
          <option value="tail_score_desc">尾盘Z分↓</option>
          <option value="xl_float_desc">净大单/流通盘%↓</option>
          <option value="float_asc">小流通盘↑</option>
          <option value="buy_ratio_desc">主买比↓</option>
          <option value="rsi_asc">RSI↑ 超卖</option>
          <option value="dy_desc">股息 DY↓</option>
          <option value="roe_desc">ROE↓</option>
          <option value="pe_asc">PE↑ 低估</option>
          <option value="mcap_desc">市值↓</option>
          <option value="chg_desc">涨幅↓</option>
        </select>
        <button id="scrRunBtn" class="btn-ghost" type="button">SQL 筛选</button>
      </div>
    </div>
    <div class="scr-presets" id="scrPresetBar" style="margin-bottom:12px">
      <span style="color:var(--muted);font-family:var(--mono);font-size:0.72rem">快捷选股雷达:</span>
      <button type="button" class="preset-btn" data-preset="watchlist">⭐ 我的自选股</button>
      <button type="button" class="preset-btn" data-preset="c_series">🔥 S2/S3+C≥3吸筹</button>
      <button type="button" class="preset-btn" data-preset="tail_z">⚡ 尾盘Z分Top(≥75)</button>
      <button type="button" class="preset-btn" data-preset="low_float_buy">🎯 低流通纯抢筹</button>
      <button type="button" class="preset-btn" data-preset="pure_buy">💎 L2纯抢筹</button>
      <button type="button" class="preset-btn" data-preset="syariah_dy">🕌 清真高股息(DY≥4%)</button>
      <button type="button" class="preset-btn" data-preset="oversold">📉 黄金坑超卖(RSI≤35)</button>
      <button type="button" class="preset-btn" data-preset="growth">🚀 主板高ROE多头</button>
      <button type="button" class="preset-btn" data-preset="traps">🚨 排雷警示(诱多/对倒)</button>
    </div>
    <div id="screenerHits" class="screener-hits">
      <div class="scr-head">
        <span id="scrSummaryText" style="color:var(--amber);font-weight:600">全市场筛选就绪</span>
        <button id="scrCloseBtn" type="button" class="btn-ghost" style="padding:3px 9px;font-size:0.72rem">收起</button>
      </div>
      <div class="scr-table-wrap">
        <table>
          <thead>
            <tr>
              <th>代码 / 简称</th>
              <th>板块</th>
              <th>现价 (RM)</th>
              <th>涨跌%</th>
              <th>RSI14</th>
              <th>趋势</th>
              <th>PE / DY% / ROE%</th>
              <th>流通盘 / 净流占%</th>
              <th>L2 主力</th>
              <th>主买% / 净流</th>
              <th>历史库</th>
            </tr>
          </thead>
          <tbody id="scrTableBody"></tbody>
        </table>
      </div>
    </div>

    <section class="ticker-strip" id="tickerStrip" aria-label="关注标的"></section>

    <section class="main-grid">
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title" id="chartTitle">价格与技术指标</h2>
          <div class="legend">
            <span style="color:#26a69a">Candles</span>
            <span style="color:#f0b90b">SMA20</span>
            <span style="color:#58a6ff">SMA50</span>
            <span style="color:rgba(139,148,158,0.75)">Bollinger</span>
            <button type="button" class="tf-btn" id="fitPriceBtn" title="缩放至全部已加载 K 线" style="padding:1px 7px;font-size:0.7rem">全景缩放</button>
          </div>
        </div>
        <div class="tf-strip" id="tfStrip" aria-label="K线周期切换"></div>
        <div class="lwc-wrap">
          <div id="priceOhlcReadout" class="lwc-ohlc">K线加载中...</div>
          <div id="priceChart" class="lwc-box" style="height:340px"></div>
        </div>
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

    <section class="panel" id="twPanel" aria-label="TradeWizard 微观主力与基本面透视" style="margin-bottom:20px">
      <div class="panel-head">
        <h2 class="panel-title">TradeWizard L2 主力防伪 &amp; 基本面透视（免 Token 直连）</h2>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <span class="tag" id="twVerdictBadge">主力状态: 加载中...</span>
          <span class="status-note" id="twMetaNote">--</span>
        </div>
      </div>

      <div class="tw-tabs" id="twTabs">
        <button type="button" class="tw-tab active" data-tab="tabL2">L2 主力与分价筹码</button>
        <button type="button" class="tw-tab" data-tab="tabHolders">大股东 &amp; 真实流通盘</button>
        <button type="button" class="tw-tab" data-tab="tabFin">近 8 季财报 (IS)</button>
        <button type="button" class="tw-tab" data-tab="tabQual">AI SWOT &amp; 护城河</button>
        <button type="button" class="tw-tab" data-tab="tabActions">官方企业行动</button>
      </div>

      <div id="tabL2" class="tw-pane active">
        <div class="kpi-row" id="twL2Kpis" style="grid-template-columns:repeat(5, minmax(0, 1fr));margin-top:0"></div>
        <div class="tw-split">
          <div>
            <div class="status-note" style="margin-bottom:6px">分价成交量 &amp; XL/XXL 机构大单分布</div>
            <div class="table-wrap" style="margin-top:0;max-height:245px">
              <table>
                <thead>
                  <tr>
                    <th>价位 (RM)</th>
                    <th>主动买量</th>
                    <th>主动卖量</th>
                    <th>买XL+XXL</th>
                    <th>卖XL+XXL</th>
                    <th>净大单股数</th>
                  </tr>
                </thead>
                <tbody id="twAggBody"></tbody>
              </table>
            </div>
          </div>
          <div>
            <div class="panel-head" style="margin-bottom:6px">
              <span class="status-note">真实内外盘主动买盘流 (buy_sell_volume)</span>
              <span class="status-note" id="bsvCountNote">--</span>
            </div>
            <div class="lwc-wrap">
              <div id="bsvEmpty" class="lwc-empty">暂无 buy_sell_volume 历史序列（权证或指数无此流）</div>
              <div id="bsvChart" class="lwc-box" style="height:232px"></div>
            </div>
          </div>
        </div>
        <div style="margin-top:12px">
          <div class="status-note" style="margin-bottom:6px">L2 机构资金多日累积轨迹 (klse_l2_daily)</div>
          <div class="table-wrap" style="margin-top:0;max-height:170px">
            <table>
              <thead>
                <tr>
                  <th>交易日</th>
                  <th>L2 净流 (RM)</th>
                  <th>主动买比%</th>
                  <th>XL 买/卖笔</th>
                  <th>对倒率</th>
                  <th>占流通盘%</th>
                  <th>主力判别</th>
                </tr>
              </thead>
              <tbody id="twL2DailyBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="tabHolders" class="tw-pane">
        <div class="kpi-row" id="twFloatKpis" style="grid-template-columns:repeat(5, minmax(0, 1fr));margin-top:0;margin-bottom:10px"></div>
        <div class="panel-head" style="margin-bottom:6px">
          <span class="status-note" id="twFloatSourceNote">大股东结构明细 (TradeWizard + Yahoo 交叉校准流通股)</span>
          <a id="klseExtLink" href="https://www.klsescreener.com" target="_blank" rel="noopener" style="color:var(--amber);font-family:var(--mono);font-size:0.74rem;text-decoration:none">KLSE Screener Sec 138 增减持公告 ↗</a>
        </div>
        <div class="table-wrap" style="margin-top:0;max-height:250px">
          <table>
            <thead>
              <tr>
                <th>股东名称</th>
                <th>性质</th>
                <th>持股数</th>
                <th>占总股本 %</th>
                <th>公告日期</th>
              </tr>
            </thead>
            <tbody id="twHoldersBody"></tbody>
          </table>
        </div>
      </div>

      <div id="tabFin" class="tw-pane">
        <div class="table-wrap" style="margin-top:0;max-height:280px">
          <table>
            <thead>
              <tr>
                <th>期末日期</th>
                <th>季度</th>
                <th>营收 (RM M)</th>
                <th>营业/税前利 (RM M)</th>
                <th>净利 (RM M)</th>
                <th>EPS</th>
                <th>DPS</th>
                <th>亮点</th>
              </tr>
            </thead>
            <tbody id="twFinBody"></tbody>
          </table>
        </div>
      </div>

      <div id="tabQual" class="tw-pane">
        <div id="twQualWrap" style="font-size:0.84rem;color:#c9d1d9">加载中...</div>
      </div>

      <div id="tabActions" class="tw-pane">
        <div class="table-wrap" style="margin-top:0;max-height:260px">
          <table>
            <thead>
              <tr>
                <th>公告日</th>
                <th>除权日 (Ex-Date)</th>
                <th>事件标题</th>
                <th>派息 / 比率</th>
              </tr>
            </thead>
            <tbody id="twActionsBody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel" aria-label="策略回测实验室">
      <div class="panel-head">
        <h2 class="panel-title">Backtest 多周期策略回测实验室（Worker 实时计算 / 含手续费与滑点）</h2>
        <span class="status-note" id="btStatus">就绪</span>
      </div>

      <div class="backtest-controls">
        <div class="field">
          <label for="btSymbol">回测标的</label>
          <select id="btSymbol"></select>
        </div>
        <div class="field">
          <label for="btTf">K线周期</label>
          <select id="btTf">
            <option value="1d" selected>日K (1d)</option>
            <option value="1w">周K (1w · ISO聚合)</option>
            <option value="4h">4小时K (4h)</option>
            <option value="1h">60分K (1h)</option>
            <option value="30m">30分K (30m)</option>
            <option value="15m">15分K (15m)</option>
            <option value="5m">5分K (5m)</option>
            <option value="1m">1分K (1m)</option>
          </select>
        </div>
        <div class="field">
          <label for="btCountback">历史深度 (K线数)</label>
          <select id="btCountback">
            <option value="500" selected>500 根 (~2年日K / 2月30m)</option>
            <option value="1250">1,250 根 (~5年日K / 全量20年周K)</option>
            <option value="2500">2,500 根 (~10年日K / 1年30m)</option>
            <option value="6000">6,000 根 (20年全量日K / 2年全量30m)</option>
          </select>
        </div>
        <div class="field">
          <label for="btStrategy">交易策略</label>
          <select id="btStrategy">
            <option value="sma_cross">SMA 均线趋势交叉</option>
            <option value="rsi_reversion">RSI 均值回归</option>
            <option value="macd_momentum">MACD 动量柱反转</option>
            <option value="bb_breakout">布林带均值回归</option>
            <option value="pocket_pivot">KLSE 口袋支点 (Pocket Pivot)</option>
            <option value="close_1630">KLSE 16:30 尾盘效应 (30m)</option>
          </select>
        </div>
        <div class="field">
          <label for="btCapital">初始资金 (RM)</label>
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
        <div class="bt-actions">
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
      <div class="lwc-wrap">
        <div id="equityReadout" class="lwc-ohlc">回测净值对比</div>
        <div id="equityChart" class="lwc-box" style="height:260px"></div>
      </div>

      <div class="kpi-row bt-kpis" id="btMetrics"></div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>入场时间</th>
              <th>出场时间</th>
              <th>入场价 (RM)</th>
              <th>出场价 (RM)</th>
              <th>触发原因</th>
              <th>收益率</th>
              <th>盈亏 (RM)</th>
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
                <th>周期</th>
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
    const TIMEFRAMES = [
      ["1m", "1分K"],
      ["5m", "5分K"],
      ["15m", "15分K"],
      ["30m", "30分K"],
      ["1h", "1小时"],
      ["4h", "4小时"],
      ["1d", "日K"],
      ["1w", "周K"]
    ];
    const STRATEGY_LABELS = {
      sma_cross: "SMA均线交叉",
      rsi_reversion: "RSI均值回归",
      macd_momentum: "MACD动量",
      bb_breakout: "布林带回归"
    };
    const REASON_LABELS = {
      signal_exit: "信号平仓",
      stop_loss: "止损平仓",
      take_profit: "止盈平仓"
    };

    const state = {
      latest: null,
      selectedSymbol: "1155",
      selectedTf: "1d",
      customSymbols: {},
      tickerCache: {},
      microCache: {},
      l2HistoryCache: {},
      watchlistSet: new Set(),
      watchlistOnly: false,
    };

    function fmtNum(v, digits = 2) {
      return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "--";
    }

    function fmtPrice(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return "--";
      const d = Math.abs(v) < 1 ? 3 : Math.abs(v) < 10 ? 3 : 2;
      return v.toFixed(d);
    }

    function fmtPct(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return "--";
      return (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
    }

    const lwcInstances = {
      price: null,
      equity: null,
      bsv: null,
    };

    function toLwcTime(raw) {
      const s = String(raw || "").trim();
      if (!s) return null;
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/);
      if (m) {
        const sec = m[3] || "00";
        const ms = Date.parse(m[1] + "T" + m[2] + ":" + sec + "Z");
        if (Number.isFinite(ms)) return Math.floor(ms / 1000);
      }
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    }

    function fmtLwcTime(t) {
      if (typeof t === "string") return t;
      if (typeof t === "number" && Number.isFinite(t)) {
        return new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
      }
      if (t && typeof t === "object" && t.year) {
        return t.year + "-" + String(t.month).padStart(2, "0") + "-" + String(t.day).padStart(2, "0");
      }
      return "--";
    }

    function cmpLwcTime(a, b) {
      if (typeof a === "number" && typeof b === "number") return a - b;
      return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    }

    function dedupeSortedSeries(rows) {
      if (!rows.length) return [];
      const byKey = new Map();
      for (const r of rows) {
        if (r && r.time !== null && r.time !== undefined) {
          byKey.set(String(r.time), r);
        }
      }
      return Array.from(byKey.values()).sort((a, b) => cmpLwcTime(a.time, b.time));
    }

    function createBaseLwcChart(containerId, heightPx, extraOpts = {}) {
      if (typeof window.LightweightCharts === "undefined") return null;
      const el = document.getElementById(containerId);
      if (!el) return null;
      const width = el.clientWidth || 720;
      const chart = window.LightweightCharts.createChart(el, {
        width,
        height: heightPx,
        layout: {
          background: { type: "solid", color: "#0e131a" },
          textColor: "#8b949e",
          fontFamily: "'JetBrains Mono', ui-monospace, monospace",
          fontSize: 11,
        },
        grid: {
          vertLines: { color: "rgba(255, 255, 255, 0.04)" },
          horzLines: { color: "rgba(255, 255, 255, 0.05)" },
        },
        crosshair: {
          mode: window.LightweightCharts.CrosshairMode.Normal,
          vertLine: { color: "rgba(240, 185, 11, 0.35)", labelBackgroundColor: "#19212c" },
          horzLine: { color: "rgba(240, 185, 11, 0.35)", labelBackgroundColor: "#19212c" },
        },
        rightPriceScale: {
          borderColor: "rgba(255, 255, 255, 0.10)",
          scaleMargins: { top: 0.08, bottom: 0.08 },
        },
        timeScale: {
          borderColor: "rgba(255, 255, 255, 0.10)",
          timeVisible: true,
          secondsVisible: false,
          rightOffset: 4,
        },
        localization: {
          timeFormatter: (t) => fmtLwcTime(t),
        },
        ...extraOpts,
      });

      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const w = Math.floor(entry.contentRect.width);
            if (w > 40) chart.applyOptions({ width: w, height: heightPx });
          }
        });
        ro.observe(el);
      }
      return chart;
    }

    function renderTfStrip() {
      const wrap = document.getElementById("tfStrip");
      wrap.innerHTML = "";
      for (const [tf, label] of TIMEFRAMES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tf-btn" + (state.selectedTf === tf ? " active" : "");
        btn.textContent = label;
        btn.onclick = () => selectTimeframe(tf);
        wrap.appendChild(btn);
      }
    }

    function updatePriceReadout(bar) {
      const el = document.getElementById("priceOhlcReadout");
      if (!el || !bar) return;
      const chgCls = bar.close >= bar.open ? "up" : "down";
      const rsiTxt = bar.rsi14 != null ? " · RSI " + fmtNum(bar.rsi14, 1) : "";
      const smaTxt = bar.sma20 != null ? " · SMA20 " + fmtPrice(bar.sma20) : "";
      el.innerHTML =
        \`<span>\${bar.labelTime}</span>\` +
        \`<span>O <strong class="\${chgCls}">\${fmtPrice(bar.open)}</strong></span>\` +
        \`<span>H <strong class="\${chgCls}">\${fmtPrice(bar.high)}</strong></span>\` +
        \`<span>L <strong class="\${chgCls}">\${fmtPrice(bar.low)}</strong></span>\` +
        \`<span>C <strong class="\${chgCls}">\${fmtPrice(bar.close)}</strong></span>\` +
        \`<span>Vol \${fmtShares(bar.volume)}\${smaTxt}\${rsiTxt}</span>\`;
    }

    function drawPriceChart(tickerData) {
      const bars = tickerData?.bars || [];
      if (!bars.length) return;

      if (!lwcInstances.price) {
        const chart = createBaseLwcChart("priceChart", 340, {
          rightPriceScale: {
            borderColor: "rgba(255, 255, 255, 0.10)",
            scaleMargins: { top: 0.10, bottom: 0.24 },
          },
        });
        if (!chart) return;
        const candles = chart.addCandlestickSeries({
          upColor: "#26a69a",
          downColor: "#ef5350",
          borderUpColor: "#26a69a",
          borderDownColor: "#ef5350",
          wickUpColor: "#26a69a",
          wickDownColor: "#ef5350",
        });
        const volume = chart.addHistogramSeries({
          priceFormat: { type: "volume" },
          priceScaleId: "",
        });
        volume.priceScale().applyOptions({ scaleMargins: { top: 0.80, bottom: 0 } });
        const sma20 = chart.addLineSeries({ color: "#f0b90b", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
        const sma50 = chart.addLineSeries({ color: "#58a6ff", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
        const bbUpper = chart.addLineSeries({ color: "rgba(139,148,158,0.5)", lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
        const bbLower = chart.addLineSeries({ color: "rgba(139,148,158,0.5)", lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });

        lwcInstances.price = { chart, candles, volume, sma20, sma50, bbUpper, bbLower, barLookup: new Map() };

        chart.subscribeCrosshairMove((param) => {
          if (!param || !param.time) {
            const lastBar = lwcInstances.price?.latestBar;
            if (lastBar) updatePriceReadout(lastBar);
            return;
          }
          const rec = lwcInstances.price?.barLookup?.get(String(param.time));
          if (rec) updatePriceReadout(rec);
        });
      }

      const inst = lwcInstances.price;
      const lastClose = Number(bars[bars.length - 1]?.close || 1);
      const pFmt = lastClose < 1
        ? { type: "price", precision: 3, minMove: 0.005 }
        : lastClose < 10
        ? { type: "price", precision: 3, minMove: 0.001 }
        : { type: "price", precision: 2, minMove: 0.01 };
      inst.candles.applyOptions({ priceFormat: pFmt });

      const cRows = [];
      const vRows = [];
      const s20Rows = [];
      const s50Rows = [];
      const bbuRows = [];
      const bblRows = [];
      const lookup = new Map();

      for (const b of bars) {
        const rawT = b.time || b.date;
        const t = toLwcTime(rawT);
        if (t === null || !Number.isFinite(Number(b.close))) continue;
        const o = Number(b.open ?? b.close);
        const h = Number(b.high ?? b.close);
        const l = Number(b.low ?? b.close);
        const c = Number(b.close);
        const v = Number(b.volume || 0);

        cRows.push({ time: t, open: o, high: h, low: l, close: c });
        vRows.push({
          time: t,
          value: v,
          color: c >= o ? "rgba(38, 166, 154, 0.38)" : "rgba(239, 83, 80, 0.38)",
        });
        if (b.sma20 != null) s20Rows.push({ time: t, value: Number(b.sma20) });
        if (b.sma50 != null) s50Rows.push({ time: t, value: Number(b.sma50) });
        if (b.bbUpper != null) bbuRows.push({ time: t, value: Number(b.bbUpper) });
        if (b.bbLower != null) bblRows.push({ time: t, value: Number(b.bbLower) });

        lookup.set(String(t), {
          labelTime: String(rawT),
          open: o,
          high: h,
          low: l,
          close: c,
          volume: v,
          sma20: b.sma20,
          rsi14: b.rsi14,
        });
      }

      const candleData = dedupeSortedSeries(cRows);
      inst.candles.setData(candleData);
      inst.volume.setData(dedupeSortedSeries(vRows));
      inst.sma20.setData(dedupeSortedSeries(s20Rows));
      inst.sma50.setData(dedupeSortedSeries(s50Rows));
      inst.bbUpper.setData(dedupeSortedSeries(bbuRows));
      inst.bbLower.setData(dedupeSortedSeries(bblRows));
      inst.candles.setMarkers([]);
      inst.barLookup = lookup;
      inst.validTimes = new Set(candleData.map((d) => String(d.time)));
      inst.latestBar = candleData.length ? lookup.get(String(candleData[candleData.length - 1].time)) : null;
      if (inst.latestBar) updatePriceReadout(inst.latestBar);

      const tf = tickerData?.timeframe || state.selectedTf;
      const isIntra = ["1m", "5m", "15m", "30m", "1h", "4h"].includes(tf);
      inst.chart.timeScale().applyOptions({ timeVisible: isIntra, secondsVisible: false });

      if (candleData.length > 220) {
        inst.chart.timeScale().setVisibleLogicalRange({
          from: candleData.length - 180,
          to: candleData.length + 3,
        });
      } else {
        inst.chart.timeScale().fitContent();
      }
    }

    function setBacktestTradeMarkers(trades, openPosition) {
      const inst = lwcInstances.price;
      if (!inst || !inst.candles || !inst.validTimes) return;
      const markers = [];
      const recentTrades = (trades || []).slice(-60);
      for (const tr of recentTrades) {
        const tIn = toLwcTime(tr.entryDate);
        if (tIn !== null && inst.validTimes.has(String(tIn))) {
          markers.push({
            time: tIn,
            position: "belowBar",
            color: "#26a69a",
            shape: "arrowUp",
            text: "B " + fmtPrice(tr.entryPrice),
          });
        }
        const tOut = toLwcTime(tr.exitDate);
        if (tOut !== null && inst.validTimes.has(String(tOut))) {
          markers.push({
            time: tOut,
            position: "aboveBar",
            color: tr.pnl >= 0 ? "#f0b90b" : "#ef5350",
            shape: "arrowDown",
            text: "S " + fmtPct(tr.returnPct),
          });
        }
      }
      if (openPosition && openPosition.entryDate) {
        const tOpen = toLwcTime(openPosition.entryDate);
        if (tOpen !== null && inst.validTimes.has(String(tOpen))) {
          markers.push({
            time: tOpen,
            position: "belowBar",
            color: "#58a6ff",
            shape: "arrowUp",
            text: "HOLD",
          });
        }
      }
      markers.sort((a, b) => cmpLwcTime(a.time, b.time));
      inst.candles.setMarkers(markers);
    }

    function updateEquityReadout(pt) {
      const el = document.getElementById("equityReadout");
      if (!el || !pt) return;
      const diffCls = pt.equity >= pt.benchmark ? "up" : "down";
      el.innerHTML =
        \`<span>\${pt.labelTime}</span>\` +
        \`<span>策略净值 <strong class="\${diffCls}">RM \${fmtNum(pt.equity)}</strong></span>\` +
        \`<span>买入持有 <strong>RM \${fmtNum(pt.benchmark)}</strong></span>\`;
    }

    function drawEquityChart(curve) {
      if (!curve || !curve.length) return;
      if (!lwcInstances.equity) {
        const chart = createBaseLwcChart("equityChart", 260, {
          rightPriceScale: {
            borderColor: "rgba(255, 255, 255, 0.10)",
            scaleMargins: { top: 0.12, bottom: 0.08 },
          },
        });
        if (!chart) return;
        const equity = chart.addAreaSeries({
          lineColor: "#26a69a",
          topColor: "rgba(38, 166, 154, 0.30)",
          bottomColor: "rgba(38, 166, 154, 0.02)",
          lineWidth: 2,
          priceFormat: { type: "price", precision: 2, minMove: 0.01 },
        });
        const benchmark = chart.addLineSeries({
          color: "#8b949e",
          lineWidth: 1.5,
          lineStyle: 2,
          priceLineVisible: false,
          priceFormat: { type: "price", precision: 2, minMove: 0.01 },
        });
        lwcInstances.equity = { chart, equity, benchmark, lookup: new Map() };

        chart.subscribeCrosshairMove((param) => {
          if (!param || !param.time) {
            const lastPt = lwcInstances.equity?.latestPt;
            if (lastPt) updateEquityReadout(lastPt);
            return;
          }
          const rec = lwcInstances.equity?.lookup?.get(String(param.time));
          if (rec) updateEquityReadout(rec);
        });
      }

      const inst = lwcInstances.equity;
      const outperform = curve[curve.length - 1].equity >= curve[0].equity;
      inst.equity.applyOptions({
        lineColor: outperform ? "#26a69a" : "#ef5350",
        topColor: outperform ? "rgba(38, 166, 154, 0.30)" : "rgba(239, 83, 80, 0.28)",
        bottomColor: outperform ? "rgba(38, 166, 154, 0.02)" : "rgba(239, 83, 80, 0.02)",
      });

      const eqRows = [];
      const bmRows = [];
      const lookup = new Map();
      for (const p of curve) {
        const rawT = p.date;
        const t = toLwcTime(rawT);
        if (t === null) continue;
        const eq = Number(p.equity);
        const bm = Number(p.benchmark);
        eqRows.push({ time: t, value: eq });
        bmRows.push({ time: t, value: bm });
        lookup.set(String(t), { labelTime: String(rawT), equity: eq, benchmark: bm });
      }
      const eqData = dedupeSortedSeries(eqRows);
      inst.equity.setData(eqData);
      inst.benchmark.setData(dedupeSortedSeries(bmRows));
      inst.lookup = lookup;
      inst.latestPt = eqData.length ? lookup.get(String(eqData[eqData.length - 1].time)) : null;
      if (inst.latestPt) updateEquityReadout(inst.latestPt);
      inst.chart.timeScale().fitContent();
    }

    function renderTickerStrip() {
      const strip = document.getElementById("tickerStrip");
      const sel = document.getElementById("btSymbol");
      strip.innerHTML = "";
      sel.innerHTML = "";

      const baseSummaries = state.latest?.summaries || [];
      const seen = new Set(baseSummaries.map((s) => s.symbol));
      const list = baseSummaries.slice();
      for (const [sym, custom] of Object.entries(state.customSymbols)) {
        if (!seen.has(sym)) list.push(custom);
      }

      for (const s of list) {
        const up = (s.changePct1d || 0) >= 0;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ticker-card" + (s.symbol === state.selectedSymbol ? " active" : "");
        const shortName = s.stockName && s.stockName !== s.symbol ? s.stockName : (s.exchange || "KLSE");
        btn.innerHTML = \`
          <div class="ticker-top">
            <span class="ticker-sym">\${s.symbol}</span>
            <span class="ticker-chg \${up ? "up" : "down"}">\${fmtPct(s.changePct1d)}</span>
          </div>
          <div class="ticker-name" title="\${s.companyName || shortName}">\${shortName}</div>
          <div class="ticker-price">RM \${fmtPrice(s.close)}</div>
          <div class="ticker-sub">
            <span>RSI \${fmtNum(s.rsi14, 1)}</span>
            <span>\${s.trend || "--"}</span>
          </div>
        \`;
        btn.onclick = () => selectSymbol(s.symbol);
        strip.appendChild(btn);

        const opt = document.createElement("option");
        opt.value = s.symbol;
        opt.textContent = s.stockName && s.stockName !== s.symbol ? \`\${s.symbol} · \${s.stockName}\` : s.symbol;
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

      const nameMap = {};
      for (const s of state.latest.summaries || []) {
        nameMap[s.symbol] = s.stockName && s.stockName !== s.symbol ? s.stockName : "";
      }

      const list = document.getElementById("briefList");
      list.innerHTML = "";
      for (const item of brief.watchlist_notes || []) {
        const div = document.createElement("div");
        div.className = "brief-item";
        const nm = nameMap[item.symbol] ? \` (\${nameMap[item.symbol]})\` : "";
        div.innerHTML = \`
          <div class="brief-item-head">
            <strong>\${item.symbol}\${nm} · 置信度 \${item.confidence}%</strong>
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
        ["最新收盘", "RM " + fmtPrice(summary.close), ""],
        ["20周期动量", fmtPct(summary.changePct20d), summary.changePct20d >= 0 ? "up" : "down"],
        ["RSI (14)", fmtNum(summary.rsi14, 1), summary.rsi14 > 70 ? "down" : summary.rsi14 < 30 ? "up" : ""],
        ["MACD 柱", fmtNum(summary.macdHist, 4), (summary.macdHist || 0) >= 0 ? "up" : "down"],
        ["ATR (14)", "RM " + fmtPrice(summary.atr14), ""],
        ["年化波动率", fmtNum(summary.vol20dAnn, 1) + "%", ""],
      ];
      wrap.innerHTML = items.map(([k, v, cls]) => \`
        <div class="kpi">
          <div class="kpi-label">\${k}</div>
          <div class="kpi-val \${cls}">\${v}</div>
        </div>
      \`).join("");
    }

    async function selectTimeframe(tf) {
      state.selectedTf = tf;
      document.getElementById("btTf").value = tf;
      renderTfStrip();
      await selectSymbol(state.selectedSymbol, tf);
    }

    function updateWatchlistBtn() {
      const btn = document.getElementById("watchToggleBtn");
      if (!btn) return;
      const inWl = state.watchlistSet.has(state.selectedSymbol);
      btn.textContent = inWl ? "★ 已自选" : "☆ 关注自选";
      btn.style.color = inWl ? "#26a69a" : "var(--amber)";
    }

    async function loadL2DailyHistory(sym) {
      const tbody = document.getElementById("twL2DailyBody");
      if (!tbody) return;
      try {
        if (!state.l2HistoryCache[sym]) {
          const res = await fetch("/api/l2/history/" + encodeURIComponent(sym));
          if (res.ok) state.l2HistoryCache[sym] = await res.json();
        }
        const rows = state.l2HistoryCache[sym]?.history || [];
        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#8b949e">暂无多日 L2 归档记录</td></tr>';
          return;
        }
        tbody.innerHTML = rows.map((r) => \`
          <tr>
            <td>\${r.trade_date}</td>
            <td class="\${(r.smart_net_rm || 0) >= 0 ? "up" : "down"}">\${(r.smart_net_rm || 0) >= 0 ? "+" : ""}\${fmtNum((r.smart_net_rm || 0) / 10000, 1)}万</td>
            <td>\${fmtNum(r.active_buy_ratio, 1)}%</td>
            <td>\${r.buy_count_xl || 0} / \${r.sell_count_xl || 0}</td>
            <td>\${fmtNum((r.churn || 0) * 100, 1)}%</td>
            <td class="\${(r.xl_net_float_pct || 0) >= 0 ? "up" : "down"}">\${r.xl_net_float_pct != null ? ((r.xl_net_float_pct >= 0 ? "+" : "") + fmtNum(r.xl_net_float_pct, 3) + "%") : "--"}</td>
            <td>\${escHtml(r.status || "--")}</td>
          </tr>
        \`).join("");
      } catch {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#8b949e">L2 历史加载失败</td></tr>';
      }
    }

    async function loadAlertsAndHealth() {
      try {
        const [hRes, wRes, aRes] = await Promise.all([
          fetch("/api/health"),
          fetch("/api/watchlist"),
          fetch("/api/alerts"),
        ]);
        if (hRes.ok) {
          const h = await hRes.json();
          const u = h.d1Stats?.klse_universe?.count;
          const l2d = h.d1Stats?.klse_l2_daily?.count;
          const tag = document.getElementById("d1HealthTag");
          if (tag && u) tag.textContent = "D1: " + u + "股 · L2日档 " + (l2d || 0);
        }
        if (wRes.ok) {
          const w = await wRes.json();
          state.watchlistSet = new Set((w.items || []).map((x) => String(x.symbol || "").toUpperCase()));
          updateWatchlistBtn();
        }
        if (aRes.ok) {
          const a = await aRes.json();
          const list = a.alerts || [];
          const btn = document.getElementById("alertsBtn");
          if (btn) btn.textContent = "🔔 预警 (" + list.length + ")";
          const box = document.getElementById("alertsList");
          if (box) {
            box.innerHTML = list.length
              ? list.map((it) => \`<div style="display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid var(--border);padding-bottom:4px"><span>\${escHtml(it.message_zh)}</span><span style="color:var(--muted);font-family:var(--mono);white-space:nowrap">\${escHtml(it.trade_date || "")}</span></div>\`).join("")
              : '<div style="color:#8b949e">暂无最新异动预警</div>';
          }
        }
      } catch {}
    }

    async function selectSymbol(symbol, tfOverride = null) {
      const sym = String(symbol || "").trim().toUpperCase();
      const tf = tfOverride || state.selectedTf || "1d";
      const cb = Number(document.getElementById("btCountback")?.value || 500);
      state.selectedSymbol = sym;
      state.selectedTf = tf;
      renderTfStrip();
      updateWatchlistBtn();
      loadL2DailyHistory(sym);

      const cacheKey = sym + ":" + tf + ":" + cb;
      if (!state.tickerCache[cacheKey]) {
        const res = await fetch(
          "/api/ticker/" + encodeURIComponent(sym) + "?tf=" + encodeURIComponent(tf) + "&countback=" + cb
        );
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          document.getElementById("btStatus").textContent = "加载失败: " + (errJson.error || res.status);
          return;
        }
        state.tickerCache[cacheKey] = await res.json();
      }

      const data = state.tickerCache[cacheKey];
      state.lastTickerData = data;
      const inLatest = (state.latest?.summaries || []).some((s) => s.symbol === sym);
      if (!inLatest && data.summary) {
        state.customSymbols[sym] = data.summary;
      }

      renderTickerStrip();
      document.getElementById("btSymbol").value = sym;
      document.getElementById("btTf").value = tf;

      const labelMap = Object.fromEntries(TIMEFRAMES);
      const shortName = data.summary?.stockName && data.summary.stockName !== sym ? \` (\${data.summary.stockName})\` : "";
      const tfLabel = labelMap[tf] || tf;
      const barCount = (data.bars || []).length;
      const arch = data.archiveInfo
        ? \` · 库 \${data.archiveInfo.totalBars}根 (\${data.archiveInfo.earliest}~\${data.archiveInfo.latest})\`
        : "";
      document.getElementById("chartTitle").textContent =
        \`\${sym}\${shortName} · \${tfLabel} 已载\${barCount}根\${arch} (\${data.summary?.source || data.storageSource})\`;
      drawPriceChart(data);
      renderIndicatorKpis(data.summary);
      loadTradeWizardMicro(sym, data.summary?.close || 0);
      await executeBacktest(false);
    }

    function fmtShares(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return "--";
      if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(2) + "M";
      if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1) + "K";
      return String(Math.round(v));
    }

    function fmtRmM(v) {
      if (typeof v !== "number" || !Number.isFinite(v)) return "--";
      return (v / 1000).toFixed(1);
    }

    function drawBsvChart(stream) {
      const emptyEl = document.getElementById("bsvEmpty");
      const countNote = document.getElementById("bsvCountNote");
      const list = (stream || []).slice(-60);
      if (countNote) countNote.textContent = list.length ? list.length + " 交易日" : "暂无流数据";
      if (!list.length) {
        if (emptyEl) emptyEl.style.display = "flex";
        if (lwcInstances.bsv?.hist) lwcInstances.bsv.hist.setData([]);
        return;
      }
      if (emptyEl) emptyEl.style.display = "none";

      if (!lwcInstances.bsv) {
        const chart = createBaseLwcChart("bsvChart", 232, {
          rightPriceScale: {
            borderColor: "rgba(255, 255, 255, 0.10)",
            scaleMargins: { top: 0.08, bottom: 0.04 },
          },
          timeScale: {
            borderColor: "rgba(255, 255, 255, 0.10)",
            timeVisible: false,
            rightOffset: 2,
          },
        });
        if (!chart) return;
        const hist = chart.addHistogramSeries({
          priceFormat: {
            type: "custom",
            formatter: (p) => Number(p).toFixed(0) + "%",
          },
          base: 0,
        });
        hist.createPriceLine({
          price: 50,
          color: "rgba(255, 255, 255, 0.25)",
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: "50%",
        });
        lwcInstances.bsv = { chart, hist };
      }

      const inst = lwcInstances.bsv;
      const rows = [];
      for (const pt of list) {
        const t = toLwcTime(pt.date);
        if (t === null) continue;
        const pct = Math.max(0, Math.min(100, Number(pt.buyPct ?? 50)));
        rows.push({
          time: t,
          value: pct,
          color: pct >= 52 ? "rgba(38,166,154,0.85)" : pct <= 48 ? "rgba(239,83,80,0.85)" : "rgba(240,185,11,0.78)",
        });
      }
      inst.hist.setData(dedupeSortedSeries(rows));
      inst.chart.timeScale().fitContent();
    }

    function renderTradeWizardPanel(bundle) {
      const sm = bundle?.smartMoney;
      const badge = document.getElementById("twVerdictBadge");
      const metaNote = document.getElementById("twMetaNote");
      if (!sm || !sm.hasL2) {
        badge.textContent = "主力状态: " + (sm?.status || "暂无L2数据");
        badge.className = "tag";
      } else {
        badge.textContent = sm.status;
        badge.className =
          "tag " +
          (sm.isDumpTrap
            ? "regime-RISK_OFF"
            : sm.isPureBuy || sm.smartNetRm > 0
            ? "regime-RISK_ON"
            : "regime-NEUTRAL");
      }
      const fm = bundle?.floatMetrics || {};
      const floatTxt = fm.floatShares
        ? " · 流通盘 " + fmtShares(fm.floatShares) + (fm.freeFloatPct != null ? " (" + fmtNum(fm.freeFloatPct, 1) + "%)" : "")
        : "";
      metaNote.textContent =
        "财报 " + (bundle?.quarterlyIncome?.length || 0) + " 季 · 企业行动 " + (bundle?.corporateActions?.length || 0) + " 条" + floatTxt;

      const l2Kpis = [
        ["L2 机构净流", sm?.hasL2 ? "RM " + fmtNum((sm.smartNetRm || 0) / 10000, 1) + "万" : "--", (sm?.smartNetRm || 0) >= 0 ? "up" : "down"],
        ["主动买盘占比", sm?.hasL2 ? fmtNum(sm.activeBuyRatio, 1) + "%" : "--", (sm?.activeBuyRatio || 50) >= 50 ? "up" : "down"],
        ["净大单占流通盘", fm.xlNetFloatPct != null ? (fm.xlNetFloatPct >= 0 ? "+" : "") + fmtNum(fm.xlNetFloatPct, 3) + "%" : "--", (fm.xlNetFloatPct || 0) >= 0 ? "up" : "down"],
        ["XL 买/卖单笔", sm?.hasL2 ? sm.buyCountXl + " / " + sm.sellCountXl : "--", ""],
        ["主力对倒率 Churn", sm?.hasL2 ? fmtNum((sm.churn || 0) * 100, 1) + "%" : "--", (sm?.churn || 0) >= 0.4 ? "down" : ""],
      ];
      document.getElementById("twL2Kpis").innerHTML = l2Kpis
        .map(([k, v, cls]) => \`
          <div class="kpi">
            <div class="kpi-label">\${k}</div>
            <div class="kpi-val \${cls}">\${v}</div>
          </div>
        \`)
        .join("");

      const aggBody = document.getElementById("twAggBody");
      const rows = sm?.rows || [];
      if (!rows.length) {
        aggBody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#8b949e">暂无分价大单明细（权证/休市无聚合记录）</td></tr>';
      } else {
        aggBody.innerHTML = rows
          .slice(0, 18)
          .map((r) => \`
            <tr>
              <td>\${fmtPrice(r.price)}</td>
              <td class="up">\${fmtShares(r.buyVol)}</td>
              <td class="down">\${fmtShares(r.sellVol)}</td>
              <td>\${fmtShares(r.buyXL + r.buyXXL)}</td>
              <td>\${fmtShares(r.sellXL + r.sellXXL)}</td>
              <td class="\${r.netSmartShares >= 0 ? "up" : "down"}">\${r.netSmartShares >= 0 ? "+" : ""}\${fmtShares(r.netSmartShares)}</td>
            </tr>
          \`)
          .join("");
      }

      drawBsvChart(bundle?.buySellStream || []);

      // Tab Holders: Free Float & Substantial Shareholders
      const symCode = bundle?.code || state.selectedSymbol || "";
      const extLink = document.getElementById("klseExtLink");
      if (extLink && symCode) {
        extLink.href = "https://www.klsescreener.com/v2/stocks/view/" + encodeURIComponent(symCode);
      }
      const floatSrcEl = document.getElementById("twFloatSourceNote");
      if (floatSrcEl) {
        floatSrcEl.textContent =
          "前15股东占比合计 " +
          (fm.twTopHoldersSumPct != null ? fmtNum(fm.twTopHoldersSumPct, 1) + "%" : "--") +
          (fm.floatSource ? " · 流通口径: " + fm.floatSource : "");
      }
      const floatKpis = [
        ["总发行股本", fm.issuedShares ? fmtShares(fm.issuedShares) : "--", ""],
        ["自由流通股 (Float)", fm.floatShares ? fmtShares(fm.floatShares) : "--", "up"],
        ["流通盘比例", fm.freeFloatPct != null ? fmtNum(fm.freeFloatPct, 1) + "%" : "--", (fm.freeFloatPct || 100) <= 30 ? "warn" : ""],
        ["内部人 / 机构%", (fm.insiderPct != null ? fmtNum(fm.insiderPct, 1) + "%" : "--") + " / " + (fm.institutionPct != null ? fmtNum(fm.institutionPct, 1) + "%" : "--"), ""],
        ["今日换手占流通%", fm.dayTurnFloatPct != null ? fmtNum(fm.dayTurnFloatPct, 2) + "%" : "--", ""],
      ];
      const floatKpisEl = document.getElementById("twFloatKpis");
      if (floatKpisEl) {
        floatKpisEl.innerHTML = floatKpis
          .map(([k, v, cls]) => \`
            <div class="kpi">
              <div class="kpi-label">\${k}</div>
              <div class="kpi-val \${cls}">\${v}</div>
            </div>
          \`)
          .join("");
      }
      const holdersBody = document.getElementById("twHoldersBody");
      const shList = bundle?.shareholders || [];
      if (holdersBody) {
        if (!shList.length) {
          holdersBody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#8b949e">暂无大股东明细数据</td></tr>';
        } else {
          holdersBody.innerHTML = shList
            .map((h) => {
              const pType = h.peopleType || "Other";
              const pBadge = pType === "Insider"
                ? '<span class="mini-badge warn">Insider</span>'
                : pType === "Institution"
                ? '<span class="mini-badge up">Institution</span>'
                : '<span style="color:var(--muted)">Substantial</span>';
              return \`
                <tr>
                  <td>\${escHtml(h.name || "--")}</td>
                  <td>\${pBadge}</td>
                  <td>\${fmtShares(Number(h.holdingValue || 0))}</td>
                  <td>\${h.percentageValue != null ? Number(h.percentageValue).toFixed(2) + "%" : "--"}</td>
                  <td>\${escHtml(h.reportedDate || "--")}</td>
                </tr>
              \`;
            })
            .join("");
        }
      }

      // Tab 2: Quarterly Income Statement
      const finBody = document.getElementById("twFinBody");
      const qList = bundle?.quarterlyIncome || [];
      if (!qList.length) {
        finBody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#8b949e">暂无季度损益表数据</td></tr>';
      } else {
        finBody.innerHTML = qList
          .map((q) => {
            const rev =
              typeof q.total_sales === "number"
                ? q.total_sales
                : (q.net_interest_income || 0) + (q.non_interest_income_bank || 0);
            const op =
              typeof q.operating_income === "number" ? q.operating_income : q.net_income_before_taxes;
            const flags = [];
            if (q.is_sales_top_quarter) flags.push('<span class="mini-badge up">营收新高</span>');
            if (q.is_net_income_top_quarter) flags.push('<span class="mini-badge up">净利新高</span>');
            if (q.is_preliminary) flags.push('<span class="mini-badge warn">初报</span>');
            return \`
              <tr>
                <td>\${q.period_end || "--"}</td>
                <td>Q\${q.fye_qtr || "-"}</td>
                <td>\${fmtRmM(rev)}</td>
                <td>\${fmtRmM(op)}</td>
                <td class="\${(q.net_income || 0) >= 0 ? "up" : "down"}">\${fmtRmM(q.net_income)}</td>
                <td>\${typeof q.diluted_eps === "number" ? q.diluted_eps.toFixed(4) : "--"}</td>
                <td>\${typeof q.dps === "number" ? q.dps.toFixed(4) : "--"}</td>
                <td>\${flags.join(" ") || "--"}</td>
              </tr>
            \`;
          })
          .join("");
      }

      // Tab 3: AI Qualitative SWOT
      const qualWrap = document.getElementById("twQualWrap");
      const q = bundle?.aiQualitative;
      if (!q) {
        qualWrap.innerHTML = '<div style="color:#8b949e;padding:12px 0">暂无 AI 定性基本面分析（权证/新股或暂无覆盖）</div>';
      } else {
        const listItems = (arr) =>
          (arr || [])
            .slice(0, 5)
            .map((x) => \`<li>\${String(x)}</li>\`)
            .join("") || "<li>--</li>";
        const ind = (q.industry || []).join(" · ");
        const ctry = (q.country || []).slice(0, 6).join(", ");
        const fx = (q.forex_sensitivity_analysis || []).slice(0, 3);
        qualWrap.innerHTML = \`
          <div style="margin-bottom:8px;color:var(--muted);font-family:var(--mono);font-size:0.75rem">行业: \${ind || "--"} | 业务市场: \${ctry || "--"}</div>
          <p style="margin:0 0 8px">\${q.description || ""}</p>
          <div style="background:var(--surface-elev);border-left:3px solid var(--amber);padding:8px 12px;border-radius:6px;margin-bottom:10px">
            <strong style="color:var(--amber);font-size:0.76rem">护城河 / USP：</strong>\${q.unique_selling_point || "--"}
          </div>
          <div class="swot-grid">
            <div class="swot-box"><h4 style="color:var(--up)">优势 (Strength)</h4><ul>\${listItems(q.strength)}</ul></div>
            <div class="swot-box"><h4 style="color:var(--down)">劣势 (Weakness)</h4><ul>\${listItems(q.weakness)}</ul></div>
            <div class="swot-box"><h4 style="color:var(--blue)">机会 (Opportunity)</h4><ul>\${listItems(q.opportunity)}</ul></div>
            <div class="swot-box"><h4 style="color:var(--amber)">威胁 (Threat)</h4><ul>\${listItems(q.threat)}</ul></div>
          </div>
          \${fx.length ? '<div style="margin-top:10px;font-size:0.78rem;color:var(--muted)"><strong>汇率敏感度：</strong>' + fx.join(" | ") + "</div>" : ""}
        \`;
      }
      const newsArr = bundle?.news || [];
      if (newsArr.length) {
        qualWrap.innerHTML += '<div style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px"><div style="color:var(--amber);font-size:0.76rem;font-weight:700;margin-bottom:6px">📰 Pickastock 中/英个股新闻</div>' +
          newsArr.map((n) => '<div style="display:flex;justify-content:space-between;gap:10px;padding:3px 0;font-size:0.78rem"><span><span class="mini-badge" style="margin-right:6px">' + escHtml(n.lang) + '</span>' + (n.url ? '<a href="' + escHtml(n.url) + '" target="_blank" rel="noopener" style="color:#c9d1d9;text-decoration:none">' + escHtml(n.title) + ' ↗</a>' : escHtml(n.title)) + '</span><span style="color:var(--muted);font-family:var(--mono);white-space:nowrap">' + escHtml(n.date) + '</span></div>').join("") +
          '</div>';
      }

      // Tab 4: Corporate Actions
      const caBody = document.getElementById("twActionsBody");
      const caList = bundle?.corporateActions || [];
      if (!caList.length) {
        caBody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#8b949e">近期无官方企业行动记录</td></tr>';
      } else {
        caBody.innerHTML = caList
          .slice(0, 20)
          .map((c) => {
            const title = c.announcementTitle || "--";
            const isDanger = /consolidation|rights/i.test(title);
            const val =
              c.entitlementInCurrency != null
                ? "RM " + Number(c.entitlementInCurrency).toFixed(4)
                : c.entitlementInPercentage != null
                ? c.entitlementInPercentage + "%"
                : c.ratioOldTerm && c.ratioNewTerm
                ? c.ratioOldTerm + ":" + c.ratioNewTerm
                : "--";
            return \`
              <tr>
                <td>\${c.announcementDate || "--"}</td>
                <td>\${c.exDate || "--"}</td>
                <td style="text-align:left">\${isDanger ? '<span class="mini-badge down" style="margin-right:6px">注意合股/配股</span>' : ""}\${title}</td>
                <td>\${val}</td>
              </tr>
            \`;
          })
          .join("");
      }
    }

    async function loadTradeWizardMicro(symbol, priceHint = 0) {
      const sym = String(symbol || "").trim().toUpperCase();
      document.getElementById("twVerdictBadge").textContent = "主力状态: 加载中...";
      try {
        if (!state.microCache[sym]) {
          const res = await fetch(
            "/api/klse/micro/" + encodeURIComponent(sym) + "?price=" + encodeURIComponent(priceHint || 0)
          );
          if (res.ok) {
            state.microCache[sym] = await res.json();
          }
        }
        if (state.selectedSymbol === sym && state.microCache[sym]) {
          renderTradeWizardPanel(state.microCache[sym]);
        }
      } catch (_) {}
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
          body.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#8b949e">暂无存档记录（点击上方「存档到 D1」保存）</td></tr>';
          return;
        }
        body.innerHTML = runs.map((r) => \`
          <tr>
            <td>\${new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}</td>
            <td>\${r.symbol}</td>
            <td>\${r.params?.timeframe || "1d"}</td>
            <td>\${STRATEGY_LABELS[r.strategy] || r.strategy}</td>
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
          tf: document.getElementById("btTf").value,
          countback: Number(document.getElementById("btCountback")?.value || 500),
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
        setBacktestTradeMarkers(data.trades, data.openPosition);
        const m = data.metrics;
        const metricCards = [
          ["期末净值", "RM " + fmtNum(m.finalEquity), m.totalReturnPct >= 0 ? "up" : "down"],
          ["策略总收益", fmtPct(m.totalReturnPct), m.totalReturnPct >= 0 ? "up" : "down"],
          ["买入持有收益", fmtPct(m.benchmarkReturnPct), m.benchmarkReturnPct >= 0 ? "up" : "down"],
          ["超额 Alpha", fmtPct(m.alphaPct), m.alphaPct >= 0 ? "up" : "down"],
          ["年化 CAGR", fmtPct(m.cagrPct), m.cagrPct >= 0 ? "up" : "down"],
          ["最大回撤", "-" + fmtNum(m.maxDrawdownPct) + "%", "down"],
          ["Sharpe 比率", fmtNum(m.sharpeRatio, 2), m.sharpeRatio >= 1 ? "up" : ""],
          ["交易数 / 胜率", m.tradeCount + " / " + fmtNum(m.winRatePct, 0) + "%", ""],
        ];
        if (data.walkForward) {
          const wf = data.walkForward;
          metricCards.push(
            ["样本内收益 (70%)", fmtPct(wf.isReturnPct) + " (S:" + fmtNum(wf.isSharpe, 2) + ")", wf.isReturnPct >= 0 ? "up" : "down"],
            ["样本外收益 (30%)", fmtPct(wf.oosReturnPct) + " (S:" + fmtNum(wf.oosSharpe, 2) + ")", wf.oosReturnPct >= 0 ? "up" : "down"]
          );
        }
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
              <td>RM \${fmtPrice(t.entryPrice)}</td>
              <td>RM \${fmtPrice(t.exitPrice)}</td>
              <td>\${REASON_LABELS[t.exitReason] || t.exitReason}</td>
              <td class="\${t.returnPct >= 0 ? "up" : "down"}">\${fmtPct(t.returnPct)}</td>
              <td class="\${t.pnl >= 0 ? "up" : "down"}">\${t.pnl >= 0 ? "+" : ""}\${fmtNum(t.pnl)}</td>
            </tr>
          \`).join("");
        }

        const openNote = data.openPosition
          ? \` · 持仓中(浮盈 \${fmtPct(data.openPosition.unrealizedReturnPct)})\`
          : "";
        const savedNote = data.savedAt ? " · 已存档至 D1" : "";
        status.textContent = \`完成 [\${data.params.timeframe || payload.tf}] (\${data.params.startDate} ~ \${data.params.endDate}, \${data.params.barsEvaluated} bars\${openNote}\${savedNote})\`;
        if (data.savedAt) await loadSavedRuns();
      } catch (err) {
        status.textContent = "错误: " + err.message;
      } finally {
        btn.disabled = false;
        saveBtn.disabled = false;
      }
    }

    function escHtml(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    async function runFullMarketScreener() {
      const box = document.getElementById("screenerHits");
      const summaryEl = document.getElementById("scrSummaryText");
      const tbody = document.getElementById("scrTableBody");
      const params = new URLSearchParams({ limit: "80" });
      if (state.watchlistOnly) params.set("watchlistOnly", "1");
      const market = document.getElementById("scrMarket")?.value || "";
      const syariah = document.getElementById("scrSyariah")?.value || "";
      const trend = document.getElementById("scrTrend")?.value || "";
      const l2 = document.getElementById("scrL2")?.value || "";
      const minPrice = document.getElementById("scrMinPrice")?.value || "";
      const maxFloatPct = document.getElementById("scrMaxFloatPct")?.value || "";
      const maxRsi = document.getElementById("scrMaxRsi")?.value || "100";
      const maxPe = document.getElementById("scrMaxPe")?.value || "";
      const minDy = document.getElementById("scrMinDy")?.value || "";
      const minRoe = document.getElementById("scrMinRoe")?.value || "";
      const stage = document.getElementById("scrStage")?.value || "";
      const minC = document.getElementById("scrMinC")?.value || "";
      const sort = document.getElementById("scrSort")?.value || "smart_net";

      if (market && market !== "ALL") params.set("market", market);
      if (syariah !== "") params.set("syariah", syariah);
      if (trend) params.set("trend", trend);
      if (l2) params.set("l2", l2);
      if (stage) params.set("stage", stage);
      if (minC) params.set("minC", minC);
      if (state.minTailScore) params.set("minTailScore", String(state.minTailScore));
      if (minPrice) params.set("minPrice", minPrice);
      if (maxFloatPct) params.set("maxFloatPct", maxFloatPct);
      if (maxRsi) params.set("maxRsi", maxRsi);
      if (maxPe) params.set("maxPe", maxPe);
      if (minDy) params.set("minDy", minDy);
      if (minRoe) params.set("minRoe", minRoe);
      if (sort) params.set("sort", sort);

      summaryEl.textContent = "正在查询 D1 全市场选股引擎...";
      box.classList.add("open");
      try {
        const res = await fetch("/api/screener?" + params.toString());
        const data = await res.json();
        const rows = data.results || [];
        const totalUni = data.totalUniverse ?? rows.length;
        const matched = data.matchedCount ?? rows.length;
        summaryEl.textContent =
          \`D1 全市场库 \${totalUni} 只 · 符合条件 \${matched} 只（展示前 \${rows.length} 只，点击任意行立即切图 + 20Y/30m 回测）\`;

        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="11" style="text-align:center;color:#8b949e">SQL 筛选无符合条件的标的，请放宽条件</td></tr>';
          return;
        }
        tbody.innerHTML = rows.map((r) => {
          const chg = Number(r.change_pct_1d || 0);
          const syTag = r.syariah ? '<span class="mini-badge up" style="margin-left:4px">S</span>' : "";
          const l2Cls = r.isDumpTrap || r.isWashTrading ? "down" : r.isPureBuy || r.smartNetRm > 0 ? "up" : "warn";
          const l2Short = r.isDumpTrap
            ? "🚨 诱多出货"
            : r.isWashTrading
            ? "⚠️ 对倒异动"
            : r.isPureBuy
            ? "💎 纯抢筹"
            : r.hasL2 && r.smartNetRm > 0
            ? "✅ 主力流入"
            : r.hasL2 && r.smartNetRm < 0
            ? "🔻 主力流出"
            : r.hasL2
            ? "💤 无XL大单"
            : "--";
          const netWan = r.hasL2 ? ((r.smartNetRm >= 0 ? "+" : "") + fmtNum(r.smartNetRm / 10000, 1) + "万") : "--";
          const buyPct = r.hasL2 ? (fmtNum(r.activeBuyRatio, 0) + "%") : "--";
          const histTxt = r.barsCount ? (r.barsCount + "日 · " + String(r.earliestDate || "").slice(0, 4) + "+") : (r.as_of_date || "--");
          const peStr = r.pe > 0 ? fmtNum(r.pe, 1) : "--";
          const dyStr = r.dy > 0 ? fmtNum(r.dy, 1) + "%" : "--";
          const roeStr = typeof r.roe === "number" && r.roe !== 0 ? fmtNum(r.roe, 1) + "%" : "--";
          const floatWarn = r.floatWarning ? ' <span title="' + r.floatWarning + '" style="color:#d29922;cursor:help">⚠</span>' : "";
          const floatStr = r.floatSharesM ? (fmtNum(r.floatSharesM, 0) + "M(" + fmtNum(r.freeFloatPct ?? 0, 0) + "%)" + floatWarn) : "--";
          const xlFloatStr = r.xlNetFloatPct != null ? ((r.xlNetFloatPct >= 0 ? "+" : "") + fmtNum(r.xlNetFloatPct, 2) + "%") : "--";
          const tailStr = r.tailScore != null ? (" · T" + fmtNum(r.tailScore, 0)) : "";
          const stageTxt = (r.stage || "S1") + " · C" + (r.cCount || 0) + tailStr;
          return \`
            <tr class="scr-row" data-sym="\${escHtml(r.symbol)}">
              <td><strong>\${escHtml(r.symbol)}</strong> · \${escHtml(r.stockName || r.symbol)}\${syTag}</td>
              <td>\${escHtml(r.market || "KLSE")}</td>
              <td>RM \${fmtPrice(r.close)}</td>
              <td class="\${chg >= 0 ? "up" : "down"}">\${fmtPct(chg)}</td>
              <td class="\${(r.rsi14 ?? 50) <= 35 ? "up" : (r.rsi14 ?? 50) >= 70 ? "down" : ""}">\${fmtNum(r.rsi14, 1)}</td>
              <td><span class="mini-badge \${r.stage === "S2" ? "up" : r.stage === "S4" ? "down" : "warn"}">\${escHtml(stageTxt)}</span></td>
              <td>\${peStr} / \${dyStr} / \${roeStr}</td>
              <td>\${floatStr} / <span class="\${(r.xlNetFloatPct || 0) >= 0 ? "up" : "down"}">\${xlFloatStr}</span></td>
              <td><span class="mini-badge \${l2Cls}" title="\${escHtml(r.l2Status || "")}">\${l2Short}</span></td>
              <td class="\${r.smartNetRm >= 0 ? "up" : "down"}">\${buyPct} / \${netWan}</td>
              <td style="color:var(--muted)">\${escHtml(histTxt)}</td>
            </tr>
          \`;
        }).join("");

        tbody.querySelectorAll("tr.scr-row").forEach((tr) => {
          tr.addEventListener("click", () => {
            const sym = tr.dataset.sym;
            if (sym) selectSymbol(sym, state.selectedTf);
          });
        });
      } catch (err) {
        summaryEl.textContent = "选股查询失败: " + err.message;
      }
    }

    let searchTimer = null;
    function setupSearchAndScreener() {
      const input = document.getElementById("klseSearchInput");
      const dropdown = document.getElementById("klseSearchDropdown");

      input.addEventListener("input", () => {
        clearTimeout(searchTimer);
        const q = input.value.trim();
        if (q.length < 2) {
          dropdown.classList.remove("open");
          dropdown.innerHTML = "";
          return;
        }
        searchTimer = setTimeout(async () => {
          try {
            const res = await fetch("/api/klse/search?q=" + encodeURIComponent(q));
            const data = await res.json();
            const items = data.results || [];
            if (!items.length) {
              dropdown.innerHTML = '<div class="search-opt"><span>无匹配 KLSE 股票或权证</span></div>';
              dropdown.classList.add("open");
              return;
            }
            dropdown.innerHTML = "";
            for (const it of items) {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "search-opt";
              const priceTxt = it.price > 0 ? "RM " + fmtPrice(it.price) : it.sector;
              const srcBadge = it.source === "D1" ? "[D1库] " : "";
              btn.innerHTML = \`
                <div style="min-width:0">
                  <div><strong>\${escHtml(it.stockCode)}</strong> · \${escHtml(it.stockName)}</div>
                  <div class="search-sub">\${srcBadge}\${escHtml(it.companyName)} (\${escHtml(it.sector)})</div>
                </div>
                <span style="color:var(--amber);white-space:nowrap">\${priceTxt}</span>
              \`;
              btn.onclick = () => {
                dropdown.classList.remove("open");
                input.value = it.stockCode + " · " + it.stockName;
                selectSymbol(it.stockCode, state.selectedTf);
              };
              dropdown.appendChild(btn);
            }
            dropdown.classList.add("open");
          } catch {}
        }, 250);
      });

      document.addEventListener("click", (e) => {
        if (!e.target.closest(".search-wrap")) dropdown.classList.remove("open");
      });

      document.getElementById("scrRunBtn").addEventListener("click", () => {
        state.watchlistOnly = false;
        state.minTailScore = null;
        runFullMarketScreener();
      });
      document.getElementById("scrCloseBtn")?.addEventListener("click", () => {
        document.getElementById("screenerHits").classList.remove("open");
      });

      document.querySelectorAll("#scrPresetBar .preset-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.watchlistOnly = false;
          state.minTailScore = null;
          document.getElementById("scrMarket").value = "ALL";
          document.getElementById("scrSyariah").value = "";
          document.getElementById("scrTrend").value = "";
          document.getElementById("scrL2").value = "";
          document.getElementById("scrStage").value = "";
          document.getElementById("scrMinC").value = "";
          document.getElementById("scrMinPrice").value = "";
          document.getElementById("scrMaxFloatPct").value = "";
          document.getElementById("scrMaxRsi").value = "100";
          document.getElementById("scrMaxPe").value = "";
          document.getElementById("scrMinDy").value = "";
          document.getElementById("scrMinRoe").value = "";
          document.getElementById("scrSort").value = "smart_net";

          const p = btn.dataset.preset;
          if (p === "watchlist") {
            state.watchlistOnly = true;
          } else if (p === "c_series") {
            document.getElementById("scrMinPrice").value = "0.20";
            document.getElementById("scrStage").value = "S2,S3";
            document.getElementById("scrMinC").value = "3";
            document.getElementById("scrL2").value = "NO_TRAP";
            document.getElementById("scrSort").value = "c_count_desc";
          } else if (p === "tail_z") {
            state.minTailScore = 75;
            document.getElementById("scrMinPrice").value = "0.20";
            document.getElementById("scrL2").value = "NO_TRAP";
            document.getElementById("scrSort").value = "tail_score_desc";
          } else if (p === "low_float_buy") {
            document.getElementById("scrMinPrice").value = "0.20";
            document.getElementById("scrMaxFloatPct").value = "45";
            document.getElementById("scrL2").value = "PURE_BUY";
            document.getElementById("scrSort").value = "xl_float_desc";
          } else if (p === "pure_buy") {
            document.getElementById("scrL2").value = "PURE_BUY";
            document.getElementById("scrSort").value = "smart_net";
          } else if (p === "syariah_dy") {
            document.getElementById("scrSyariah").value = "1";
            document.getElementById("scrMinDy").value = "4";
            document.getElementById("scrL2").value = "NO_TRAP";
            document.getElementById("scrSort").value = "dy_desc";
          } else if (p === "oversold") {
            document.getElementById("scrMinPrice").value = "0.20";
            document.getElementById("scrMaxRsi").value = "35";
            document.getElementById("scrL2").value = "NO_TRAP";
            document.getElementById("scrSort").value = "rsi_asc";
          } else if (p === "growth") {
            document.getElementById("scrMarket").value = "MAIN";
            document.getElementById("scrTrend").value = "UPTREND";
            document.getElementById("scrMinRoe").value = "12";
            document.getElementById("scrL2").value = "NO_TRAP";
            document.getElementById("scrSort").value = "roe_desc";
          } else if (p === "traps") {
            document.getElementById("scrL2").value = "DUMP_TRAP";
            document.getElementById("scrSort").value = "smart_net";
          }
          runFullMarketScreener();
        });
      });

      document.getElementById("watchToggleBtn")?.addEventListener("click", async () => {
        const sym = state.selectedSymbol;
        if (!sym) return;
        const inWl = state.watchlistSet.has(sym);
        if (inWl) {
          const res = await fetch("/api/watchlist?symbol=" + encodeURIComponent(sym), { method: "DELETE" });
          if (res.ok) state.watchlistSet.delete(sym);
        } else {
          const res = await fetch("/api/watchlist", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ symbol: sym, notes: "看板加入" }),
          });
          if (res.ok) state.watchlistSet.add(sym);
        }
        updateWatchlistBtn();
      });

      document.getElementById("alertsBtn")?.addEventListener("click", () => {
        document.getElementById("alertsDrawer")?.classList.toggle("open");
      });
      document.getElementById("alertsCloseBtn")?.addEventListener("click", () => {
        document.getElementById("alertsDrawer")?.classList.remove("open");
      });
    }

    async function init() {
      renderTfStrip();
      setupSearchAndScreener();
      loadAlertsAndHealth();
      document.querySelectorAll("#twTabs .tw-tab").forEach((btn) => {
        btn.addEventListener("click", () => {
          document.querySelectorAll("#twTabs .tw-tab").forEach((b) => b.classList.remove("active"));
          document.querySelectorAll("#twPanel .tw-pane").forEach((p) => p.classList.remove("active"));
          btn.classList.add("active");
          const pane = document.getElementById(btn.dataset.tab);
          if (pane) pane.classList.add("active");
          if (btn.dataset.tab === "tabL2" && state.microCache[state.selectedSymbol]) {
            drawBsvChart(state.microCache[state.selectedSymbol].buySellStream || []);
          }
        });
      });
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
      await selectSymbol(state.selectedSymbol, "1d");
      await loadSavedRuns();
    }

    document.getElementById("btStrategy").addEventListener("change", () => {
      toggleStrategyInputs();
      executeBacktest(false);
    });
    document.getElementById("btSymbol").addEventListener("change", (e) => selectSymbol(e.target.value, state.selectedTf));
    document.getElementById("btTf").addEventListener("change", (e) => selectTimeframe(e.target.value));
    document.getElementById("btCountback").addEventListener("change", () => selectSymbol(state.selectedSymbol, state.selectedTf));
    document.getElementById("runBtBtn").addEventListener("click", () => executeBacktest(false));
    document.getElementById("saveBtBtn").addEventListener("click", () => executeBacktest(true));
    document.getElementById("fitPriceBtn")?.addEventListener("click", () => {
      lwcInstances.price?.chart?.timeScale().fitContent();
    });
    window.addEventListener("resize", () => {
      for (const [key, cid] of [["price", "priceChart"], ["equity", "equityChart"], ["bsv", "bsvChart"]]) {
        const inst = lwcInstances[key];
        const el = document.getElementById(cid);
        if (inst?.chart && el && el.clientWidth > 40) {
          inst.chart.applyOptions({ width: el.clientWidth });
        }
      }
    });

    toggleStrategyInputs();
    init();
  </script>
</body>
</html>`;
}
