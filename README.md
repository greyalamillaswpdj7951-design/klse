# Stock Pulse · Cloudflare Worker + D1 (免绑卡 SQLite) + GitHub Actions + Antigravity SDK

全链路**零绑卡、零服务器月费**架构：
1. **GitHub Actions（`.github/workflows/update_stocks.yml`）**：美股交易时段每 30 分钟自动拉起 Python 流水线（或手动触发）。
2. **Python ETL + 指标 + AI 研判（`pipeline/`）**：
   - `yfinance` 抓取最新日线 OHLCV → 去重/空值/异常价清洗 → 计算 `SMA20/50`、`EMA12/26`、`RSI14`、`MACD`、`Bollinger Bands`、`ATR14`、`20D 年化波动率`；
   - **Antigravity SDK（`gemini-3.5-flash-lite`，免费层 `500 RPD`）** 生成结构化 `MarketBrief` JSON（带快照哈希缓存，盘后数据未变时不重复消耗 API 额度）；
   - 通过 Cloudflare D1 REST API 增量 `UPSERT` 到 **Cloudflare D1（免绑卡 5 GB Serverless SQLite）**，每次仅写入 **1 行快照 + N 行股票**（例如 7 只股票每天总计不到 400 行写入，远低于 D1 免费层 10 万行/天限制）。同时也兼容可选 S3 / R2 上传与本地 SQLite 镜像。
3. **Cloudflare Worker 边缘面板与回测引擎（`worker/`）**：
   - 从 D1 绑定（`env.DB`）读取清洗好的指标数据，渲染量化终端面板；
   - `GET /api/screener?maxRsi=45&trend=UPTREND` 支持基于 D1 SQL 的全市场指标筛选；
   - `POST /api/backtest` 在 Worker 边缘节点实时运行策略回测（支持 `SMA 交叉`、`RSI 均值回归`、`MACD 动量`、`布林带回归`），点击 **「存档到 D1」** 可持久化保存回测记录（`GET /api/backtests`）。

---

## 本地运行与测试

```bash
cd /home/antigravity/stock-pulse-dashboard

# 1. 运行 Python 流水线（生成本地 data/local_d1.sqlite、JSON 与 Worker 种子）
.venv/bin/python -m pipeline.run_pipeline

# 2. 运行 Python + Node 单元测试
.venv/bin/pytest -v
node --test worker/tests/worker.test.mjs

# 3. 本地启动预览服务器（使用 Node 内置 SQLite 模拟 Cloudflare D1）
node worker/dev_server.mjs
```

---

## 免绑卡一键上线到 Cloudflare + GitHub Actions

1. **创建免费 Cloudflare D1 数据库并部署 Worker（全程无需绑卡）**：
   ```bash
   cd worker
   npm install
   npx wrangler login
   npx wrangler d1 create stock-pulse-db
   # 把输出的 database_id 填入 worker/wrangler.toml 并取消 [[d1_databases]] 注释
   npx wrangler d1 execute stock-pulse-db --remote --file=./schema.sql
   npx wrangler deploy
   ```
2. **创建 Cloudflare API Token**（My Profile → API Tokens → Create Custom Token → 权限选 `Account -> D1 -> Edit`），并记下你的 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_D1_DATABASE_ID`。
3. **配置 GitHub 仓库 Secrets**（**Settings → Secrets and variables → Actions**）：
   - `GEMINI_API_KEY`
   - `CLOUDFLARE_ACCOUNT_ID`
   - `CLOUDFLARE_D1_DATABASE_ID`
   - `CLOUDFLARE_API_TOKEN`
