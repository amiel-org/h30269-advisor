// Dual-sleeve unified equity pool dashboard assembler for Cloudflare Worker & local server.
import backtestReport from "../../portfolio/reports/results.json" with { type: "json" };
import { PORTFOLIO_CONFIG, classifyRegime, computePortfolioTargets } from "./portfolio-model.js";

export const PORTFOLIO_SERVICE_VERSION = "v1.1.1";

function safeNum(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function assemblePortfolioDashboard(hs300Data, h30269Payload, now = new Date()) {
  const liveAnalysis = hs300Data?.analysis;
  const useLive = liveAnalysis?.quality?.available === true && liveAnalysis.quality.can_decide === true;
  const officialReady = hs300Data?.quality?.actionable === true && !hs300Data.source_warning && !hs300Data.refresh_error;
  const hsAnalysis = (useLive || !officialReady) ? liveAnalysis || {} : {};
  const hsConsensus = hsAnalysis.consensus || hs300Data?.consensus || {};
  const hsWindows = hsAnalysis.windows || hs300Data?.windows || {};
  const hsAgreed = Boolean(hsConsensus.agreed && Number.isFinite(hsConsensus.exposure));
  const hsBacktestLastExp = safeNum(hs300Data?.chart?.exposure?.at(-1), 0.375);
  const hsFloor = safeNum(hsConsensus.min_exposure ?? hsWindows?.full?.exposure, null);
  const hsCeil = safeNum(hsConsensus.max_exposure ?? hsWindows?.full?.exposure, null);
  // Reference source: a real consensus target when the windows agree, otherwise
  // the most conservative window.  Falling back to the backtest path's last
  // exposure used to propagate a locked-flat 0% straight into the pool.
  const hsRefExposure = hsAgreed
    ? hsConsensus.exposure
    : (Number.isFinite(hsFloor) ? hsFloor : hsBacktestLastExp);
  const hsRefSource = hsAgreed ? "consensus"
    : (Number.isFinite(hsFloor) ? "conservative_floor" : "model_path");
  const hsModelPathExposure = hsBacktestLastExp;
  const hsBelowFloor = Number.isFinite(hsFloor) && hsModelPathExposure < hsFloor - 0.05;
  const hsPePct = safeNum(hsWindows.full?.pe_percentile ?? hsAnalysis.pe_percentile ?? hs300Data?.pe_percentile, null);
  const hsErpPct = safeNum(hsWindows.full?.erp_percentile ?? hsAnalysis.erp_percentile ?? hs300Data?.erp_percentile, null);
  const hsAvailable = hsAnalysis.quality?.available === true || hs300Data?.quality?.analysis_available === true || officialReady;
  const hsCanDecide = useLive || officialReady;
  const hsRepair = officialReady && hs300Data?.consensus?.agreed === false ? hs300Data.reentry_repair : null;

  const hResult = h30269Payload?.result || h30269Payload || {};
  const hMetrics = hResult.metrics || {};
  const hEval = hResult.evaluation || {};
  const hQuality = hResult.quality || { blockers: ["红利低波数据待核验"], confidence: "低" };
  const hCode = String(hEval.action_code || "hold");
  const hPePct = safeNum(hMetrics.pe_percentile, null);
  const hAdjSpread = safeNum(hMetrics.beta_adjusted_spread_pct ?? hMetrics.relative_spread_pct, null);
  const hOverheat = Boolean(
    hMetrics.beta_consensus?.robust_overheat
    || ["overheat_watch", "overheat_protected", "reduce_ready", "reduce_core_review", "pause_add"].includes(hCode)
    || hCode.startsWith("reduce_tactical_"),
  );
  const hBlocked = Boolean(hQuality.blockers?.length);

  // Reference standalone exposure for H30269 when no user position is entered yet.
  // Derived from the configured core floor / tactical cap instead of magic
  // numbers, and always published together with the full band below.
  const hBand = PORTFOLIO_CONFIG.reference_bands.h30269;
  const fill = hBand.tactical_fill;
  let tacticalFill = fill.hold;
  if (hCode.startsWith("buy_")) tacticalFill = fill.buy;
  else if (hCode === "reduce_core_review") tacticalFill = fill.core_review;
  else if (hCode.startsWith("reduce_tactical_") || hCode === "reduce_ready") tacticalFill = fill.reduce;
  else if (hCode === "valuation_high_watch" || hCode === "pause_add" || hCode.startsWith("overheat")) tacticalFill = fill.pause;
  const hRefExposure = Math.min(hBand.heavy_line, hBand.core_floor + hBand.tactical_cap * tacticalFill);

  const modelTargets = computePortfolioTargets(
    hsRefExposure,
    hRefExposure,
    hsPePct,
    hPePct,
    hAdjSpread,
    hOverheat,
    PORTFOLIO_CONFIG,
  );
  const regime = classifyRegime(hsPePct, hPePct, hOverheat, hsRefExposure, hRefExposure);

  return {
    version: PORTFOLIO_CONFIG.version,
    service_version: PORTFOLIO_SERVICE_VERSION,
    generated_at: new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 19),
    config: PORTFOLIO_CONFIG,
    regime,
    reference_allocation: {
      ...modelTargets,
      hs300_ref_standalone: hsRefExposure,
      hs300_ref_source: hsRefSource,
      hs300_band: [hsFloor, hsCeil],
      hs300_model_path_exposure: hsModelPathExposure,
      hs300_model_path_below_floor: hsBelowFloor,
      h30269_ref_standalone: hRefExposure,
      h30269_band: [hBand.core_floor, hBand.heavy_line],
      h30269_core_band: [hBand.core_floor, hBand.core_cap],
      h30269_tactical_cap: hBand.tactical_cap,
      note: "此为模型参考配比（沪深300取共识目标；分歧时取最保守窗口下沿。红利低波取核心仓下限+战术仓按信号填充）。"
        + "单点参考值只是区间内的一个位置，请以区间和你的真实持仓为准；填入真实持仓后将按总资金池精确测算调仓动作。",
    },
    sleeves: {
      hs300: {
        name: "沪深300（宽基进攻引擎）",
        model_version: hs300Data?.model_version || "v2.5",
        as_of: hsAnalysis.date || hs300Data?.as_of || null,
        time: hsAnalysis.time || null,
        price: safeNum(hsAnalysis.price ?? hs300Data?.price_index?.level, null),
        pe: safeNum(hsAnalysis.pe ?? hs300Data?.pe, null),
        pe_percentile: hsPePct,
        erp: safeNum(hsAnalysis.erp ?? hs300Data?.erp, null),
        erp_percentile: hsErpPct,
        agreed: hsAgreed,
        consensus_exposure: hsAgreed ? hsConsensus.exposure : "HOLD",
        window_min: safeNum(hsConsensus.min_exposure, null),
        window_max: safeNum(hsConsensus.max_exposure, null),
        windows: hsWindows,
        execution: hs300Data?.execution || {},
        reentry_repair: hsRepair,
        available: hsAvailable,
        can_decide: hsCanDecide,
        quote_status: hsAnalysis.quote_quality?.status || "settled",
        reason: hsAnalysis.quality?.reason || "",
      },
      h30269: {
        name: "红利低波（价值压舱引擎）",
        model_version: hResult.model_version || "V3.2-auto-1.0",
        as_of: hMetrics.trade_date || null,
        close: safeNum(hMetrics.close, null),
        tr_close: safeNum(hMetrics.tr_close, null),
        pe: safeNum(hMetrics.pe, null),
        pe_percentile: hPePct,
        dividend_yield_pct: safeNum(hMetrics.dividend_yield_pct, null),
        bond10_pct: safeNum(hMetrics.bond10_pct, null),
        equity_bond_spread_pct: safeNum(hMetrics.equity_bond_spread_pct, null),
        bond_support: hMetrics.bond_support || "--",
        beta_adjusted_spread_pct: hAdjSpread,
        relative_zone: hMetrics.relative_zone || "--",
        action_code: hCode,
        decision: hEval.decision || "--",
        reason: hEval.reason || "",
        confirmed: Boolean(hEval.confirmed),
        execution: hEval.execution || { pct: 0, planned_pct: 0, scope: "无", core_action: "不动" },
        overheat: hOverheat,
        quote_status: hResult.sources?.target?.quote_status || "历史收盘",
        quote_time: hResult.sources?.target?.quote_time ?? null,
        blocked: hBlocked,
        blockers: hQuality.blockers || [],
        confidence: hQuality.confidence || "中",
      },
    },
    backtest: backtestReport,
    disclosures: [
      "双资产总池以家庭权益类专用总资金池（沪深300 + 红利低波 + 权益预留现金）为 100% 分母，不含日常应急现金或债基。",
      "基础预算按 50% 沪深300 / 50% 红利低波划分；当一侧闲置时，按 50% 补位系数与平滑 PE 估值衰减向另一侧释放额度（沪深300上限 65%，红利低波上限 70%，新增买入须保留至少 10% 现金）。",
      "防误杀保护：若某侧仅因估值温和抬升导致补位系数收窄、但该侧主策略并未触发卖出且总仓未超上限，则维持现有持仓，避免无谓摩擦换手。",
      "下方历史研究采用两条独立模拟仓位生成组合目标。上方调仓清单按实际仓位和已确认信号计算。",
    ],
  };
}
