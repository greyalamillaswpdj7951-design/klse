"""Antigravity SDK structured AI analysis over cleaned stock metrics."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional

import pydantic
from google.antigravity import Agent, LocalAgentConfig, types


class TickerBrief(pydantic.BaseModel):
    symbol: str
    bias: Literal["BULLISH", "NEUTRAL", "BEARISH"]
    confidence: int = pydantic.Field(ge=1, le=100)
    key_levels: str
    rationale_zh: str
    risk_note_zh: str


class MarketBrief(pydantic.BaseModel):
    market_regime: Literal["RISK_ON", "NEUTRAL", "RISK_OFF"]
    headline_zh: str
    summary_zh: str
    watchlist_notes: List[TickerBrief]


def build_deterministic_fallback(
    summaries: List[Dict[str, Any]],
    reason: str = "",
    market_breadth: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Zero-cost deterministic brief when AI call is skipped or rate-limited."""
    up_count = sum(1 for s in summaries if (s.get("changePct1d") or 0) >= 0)
    regime = "RISK_ON" if up_count > len(summaries) / 2 else (
        "RISK_OFF" if up_count <= len(summaries) / 3 else "NEUTRAL"
    )
    notes = []
    for s in summaries:
        chg = s.get("changePct1d") or 0.0
        rsi = s.get("rsi14") or 50.0
        trend = s.get("trend", "CONSOLIDATION")
        bias = "BULLISH" if trend == "UPTREND" and rsi < 72 else (
            "BEARISH" if trend == "DOWNTREND" or rsi > 78 else "NEUTRAL"
        )
        sma20 = s.get("sma20") or s.get("close")
        sma50 = s.get("sma50") or s.get("close")
        notes.append(
            {
                "symbol": s["symbol"],
                "bias": bias,
                "confidence": 65,
                "key_levels": f"SMA20=RM {sma20} / SMA50=RM {sma50}",
                "rationale_zh": (
                    f"{s.get('stockName') or s['symbol']} 最新收盘 RM {s['close']}（{chg:+.2f}%），"
                    f"RSI14={rsi:.1f}，处于 {trend}。"
                ),
                "risk_note_zh": "留意马股均线支撑/阻力及成交量（Shares）配合情况。",
            }
        )
    breadth_note = ""
    if market_breadth:
        breadth_note = (
            f" 全市场 {market_breadth.get('total', 0)} 只标的中上涨 {market_breadth.get('advancers', 0)} 只，"
            f"L2 纯抢筹 {market_breadth.get('pureBuyCount', 0)} 只，诱多陷阱 {market_breadth.get('dumpTrapCount', 0)} 只。"
        )
    return {
        "generatedBy": "deterministic_fallback",
        "fallbackReason": reason,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "market_regime": regime,
        "headline_zh": f"马股 KLSE 量化快照更新（{up_count}/{len(summaries)} 只自选标的收涨）",
        "summary_zh": f"已基于 MYT 时区对齐的 KLSE OHLCV 与均线/RSI/MACD 指标完成定量研判。{breadth_note}".strip(),
        "watchlist_notes": notes,
    }


async def _run_antigravity_analysis(
    summaries: List[Dict[str, Any]],
    api_key: str,
    model: str,
    market_breadth: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    compact_payload = json.dumps(summaries, ensure_ascii=False)
    breadth_block = (
        f"\n全市场截面宽度与 L2 资金统计（JSON）：\n{json.dumps(market_breadth, ensure_ascii=False)}\n"
        if market_breadth
        else ""
    )
    prompt = (
        "以下是刚完成清洗（MYT 时区对齐、成交量为股数 Shares）并融合 TradeWizard L2 机构特大单筹码数据的"
        "马来西亚交易所（KLSE / Bursa Malaysia）关注列表最新截面数据（JSON）：\n"
        f"{compact_payload}\n"
        f"{breadth_block}\n"
        "请作为严谨的马股量化投研分析师，结合涨跌幅、20日动量、SMA20/SMA50 排列、RSI14、MACD 柱状图、ATR14、量比、"
        "以及 TradeWizard L2 主力判别（`smartMoneyStatus`、`smartNetRm`、`activeBuyRatio` 主动买盘占比、`churn` 对倒率）和全市场宽度统计，"
        "生成结构化中文市场简报。要求：\n"
        "1. 客观依据给出的指标与 L2 主力数据，不编造未提供的新闻或价格；\n"
        "2. 货币单位为令吉（RM），提及个股时可附上简称（如 1155 MAYBANK），且避免重复列举同一只股票名称；\n"
        "3. 每个标的给出明确多空偏向（BULLISH/NEUTRAL/BEARISH）、置信度(1-100)、关键价位（RM）、简短理由（含主力动向）和风险提示；\n"
        "4. 输出严格匹配 MarketBrief JSON Schema。"
    )

    config = LocalAgentConfig(
        api_key=api_key,
        model=model,
        system_instructions=(
            "You are a quantitative Bursa Malaysia (KLSE) market analyst. Analyze the provided "
            "pre-computed JSON indicators directly and return structured JSON matching MarketBrief. "
            "Do not call external tools."
        ),
        capabilities=types.CapabilitiesConfig(
            enable_subagents=False,
            enabled_tools=[types.BuiltinTools.FINISH],
        ),
        response_schema=MarketBrief,
        budget_config=types.BudgetConfig(
            max_model_calls=3,
            max_tool_calls=2,
            max_total_tokens=40_000,
        ),
    )

    async with Agent(config=config) as agent:
        response = await agent.chat(prompt)
        structured = await response.structured_output()
        if not structured:
            raw_text = (await response.text()).strip()
            structured = MarketBrief.model_validate_json(raw_text).model_dump()

        usage = getattr(response, "usage_metadata", None)
        structured["generatedBy"] = f"google-antigravity:{model}"
        structured["generatedAt"] = datetime.now(timezone.utc).isoformat()
        structured["totalTokens"] = (
            getattr(usage, "total_token_count", None) if usage else None
        )
        return structured


def analyze_market_with_agent(
    summaries: List[Dict[str, Any]],
    *,
    api_key: str,
    model: str = "gemini-3.5-flash-lite",
    skip_agent: bool = False,
    market_breadth: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Run Antigravity structured market analysis with resilient fallback."""
    if skip_agent:
        return build_deterministic_fallback(
            summaries, reason="skip_agent=True", market_breadth=market_breadth
        )
    if not api_key:
        return build_deterministic_fallback(
            summaries, reason="missing GEMINI_API_KEY", market_breadth=market_breadth
        )

    try:
        return asyncio.run(
            _run_antigravity_analysis(summaries, api_key, model, market_breadth=market_breadth)
        )
    except Exception as exc:
        return build_deterministic_fallback(
            summaries, reason=str(exc)[:240], market_breadth=market_breadth
        )
