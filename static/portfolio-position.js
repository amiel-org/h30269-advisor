// Pure browser + Node shared position calculator for the unified family equity pool.
import { hs300CloseMatches, hs300ReentryTarget } from "./hs300-position.js";

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function cleanZero(value) {
  return Math.abs(value) < 1e-9 ? 0 : value;
}

export function calculatePortfolioPosition(data, hs300PctText, h30269PctText, budgetText = "", { divTacticalPctText = "", cooldown = {}, cashOnly = false, availableCash = null } = {}) {
  const hsRaw = String(hs300PctText ?? "").trim();
  const divRaw = String(h30269PctText ?? "").trim();
  if (!hsRaw || !divRaw) {
    return { valid: false, reason: "请填写当前沪深300与红利低波各占家庭权益总资金池的百分比（例如 25 和 35）。" };
  }
  const hsPct = Number(hsRaw);
  const divPct = Number(divRaw);
  if (!Number.isFinite(hsPct) || !Number.isFinite(divPct) || hsPct < 0 || divPct < 0 || hsPct > 100 || divPct > 100) {
    return { valid: false, reason: "持仓比例请输入 0–100 之间的有效数字。" };
  }
  if (hsPct + divPct > 100 + 1e-6) {
    return { valid: false, reason: `两项持仓之和（${(hsPct + divPct).toFixed(1)}%）不能超过 100%，请以同一权益总资金池为分母。` };
  }
  const tacticalRaw = String(divTacticalPctText ?? "").trim();
  const divTacticalPct = tacticalRaw === "" ? null : Number(tacticalRaw);
  if (divTacticalPct !== null && (!Number.isFinite(divTacticalPct) || divTacticalPct < 0 || divTacticalPct > divPct + 1e-6)) {
    return { valid: false, reason: "红利战术仓需介于 0 和红利总持仓之间，并使用同一资金池口径。" };
  }
  const budgetRaw = String(budgetText ?? "").trim();
  const capital = budgetRaw ? Number(budgetRaw) : null;
  if (budgetRaw && (!Number.isFinite(capital) || capital <= 0)) {
    return { valid: false, reason: "总权益资金池金额需大于 0，或留空只看比例。" };
  }

  const cfg = data?.config || {
    base_weights: { hs300: 0.5, h30269: 0.5 },
    max_sleeve_weights: { hs300: 0.65, h30269: 0.7 },
    max_total_equity: 0.9,
    min_cash_buffer: 0.1,
    spillover_ratio: 0.5,
    valuation_taper: {
      hs300_pe_full_pct: 45,
      hs300_pe_zero_pct: 65,
      hs300_min_standalone_exposure: 0.25,
      hs300_overheat_pe_pct: 70,
      h30269_pe_full_pct: 70,
      h30269_pe_zero_pct: 85,
      h30269_overheat_spread_pct: 5,
      h30269_heavy_line: 0.8,
      h30269_core_floor: 0.45,
    },
    rebalance: { deadband: 0.05, max_step: 0.1, cooldown_trading_days: 5, no_cliff_sell: true },
  };
  const hs = data?.sleeves?.hs300 || {};
  const div = data?.sleeves?.h30269 || {};
  const baseHs = cfg.base_weights.hs300;
  const baseDiv = cfg.base_weights.h30269;
  const maxHs = cfg.max_sleeve_weights.hs300;
  const maxDiv = cfg.max_sleeve_weights.h30269;
  const maxTotal = Math.min(cfg.max_total_equity, 1 - cfg.min_cash_buffer);
  const spillover = cfg.spillover_ratio;
  const vt = cfg.valuation_taper;
  const deadband = cfg.rebalance.deadband;
  const maxStep = cfg.rebalance.max_step;

  const curHs = hsPct / 100;
  const curDiv = divPct / 100;
  const curCash = Math.max(0, 1 - curHs - curDiv);
  const liquidCash = Number.isFinite(availableCash) ? clamp(availableCash, 0, curCash) : curCash;

  // Compute smooth spillover factors using the user's real idle budget on each side
  const hsStandalone = hs.agreed && Number.isFinite(hs.consensus_exposure)
    ? hs.consensus_exposure
    : clamp(curHs / Math.max(1e-9, baseHs), 0, 1);
  const idleHs = Math.max(0, baseHs - curHs);
  const idleDiv = Math.max(0, baseDiv - curDiv);

  const divFactor = (div.overheat || div.blocked !== false || (Number.isFinite(div.beta_adjusted_spread_pct) && div.beta_adjusted_spread_pct >= vt.h30269_overheat_spread_pct))
    ? 0
    : !Number.isFinite(div.pe_percentile)
      ? 0
      : clamp((vt.h30269_pe_zero_pct - div.pe_percentile) / Math.max(1e-9, vt.h30269_pe_zero_pct - vt.h30269_pe_full_pct), 0, 1);

  const hsFactor = (!hs.available || hsStandalone < vt.hs300_min_standalone_exposure - 1e-12)
    ? 0
    : !Number.isFinite(hs.pe_percentile)
      ? 0
      : clamp((vt.hs300_pe_zero_pct - hs.pe_percentile) / Math.max(1e-9, vt.hs300_pe_zero_pct - vt.hs300_pe_full_pct), 0, 1);

  const effHsBudget = Math.min(maxHs, baseHs + spillover * hsFactor * idleDiv);
  const effDivBudget = Math.min(maxDiv, baseDiv + spillover * divFactor * idleHs);

  // A proposed order must pass its own signal and data checks before it can fund another order.
  const reasons = [];
  let targetHs = curHs;
  let moveHs = 0;
  let hsReason = "";
  const hsExecution = hs.execution || {};
  const reentry = hs.available && hs.agreed === false && effHsBudget > 0
    ? hs300ReentryTarget(hs.reentry_repair, curHs / effHsBudget, hs.windows) : null;
  if (!hs.available) {
    hsReason = "沪深300行情基准暂不可用，暂缓操作。";
  } else if (hs.agreed && Number.isFinite(hs.consensus_exposure)) {
    targetHs = Math.min(maxHs, effHsBudget * hs.consensus_exposure);
    const gap = targetHs - curHs;
    const extreme = hsExecution.clean_extremes === true && [0, 1].includes(hs.consensus_exposure);
    const directionConfirmed = gap > 0 ? hsExecution.buy_confirmed === true : hsExecution.sell_confirmed === true;
    if (Math.abs(gap) <= deadband + 1e-9 && !extreme) {
      hsReason = `沪深300目标占总池 ${(targetHs * 100).toFixed(1)}%，与现仓差在死区内。`;
    } else if (Math.abs(gap) < 1e-9) {
      hsReason = "沪深300现仓已达目标。";
    } else if (hs.can_decide !== true || !directionConfirmed || !hs300CloseMatches(hsExecution, hs.consensus_exposure)) {
      hsReason = `沪深300参考目标 ${(targetHs * 100).toFixed(1)}%，等待对应目标的收盘确认及有效数据。`;
    } else {
      moveHs = Math.sign(gap) * Math.min(Math.abs(gap), maxStep);
      hsReason = `沪深300三窗口一致，单策略目标 ${(hs.consensus_exposure * 100).toFixed(1)}%，折合总池目标 ${(targetHs * 100).toFixed(1)}%。`;
    }
  } else if (reentry !== null && hs.can_decide === true) {
    targetHs = Math.min(maxHs, effHsBudget * reentry);
    const step = effHsBudget * (hsExecution.step_size ?? 0.125);
    moveHs = Math.max(0, Math.min(targetHs - curHs, maxStep, step));
    hsReason = "三个窗口连续收盘支持持仓，空仓补回一档。";
  } else {
    hsReason = "沪深300三窗口分歧，维持现仓。";
    if (Number.isFinite(hs.window_max) && curHs > effHsBudget * hs.window_max + deadband + 1e-9) {
      hsReason += ` 当前持仓高于三窗口参考上限（占总池 ${(effHsBudget * hs.window_max * 100).toFixed(1)}%）。`;
    }
  }

  let targetDiv = curDiv;
  let moveDiv = 0;
  let divReason = "";
  const hCode = String(div.action_code || "hold");
  const divCapInPool = Math.min(maxDiv, effDivBudget * vt.h30269_heavy_line);
  const divCoreFloorInPool = baseDiv * vt.h30269_core_floor;
  const tactical = divTacticalPct === null ? null : Math.min(curDiv, divTacticalPct / 100);
  const requestedDiv = Number(div.execution?.pct) / 100 * effDivBudget;
  const buyDiv = hCode.startsWith("buy_");
  const coreReview = hCode === "reduce_core_review";
  const reduceDiv = coreReview || hCode.startsWith("reduce_tactical_") || hCode === "reduce_ready";
  if (div.blocked !== false) {
    divReason = `红利低波数据待核验${div.blockers?.length ? `（${div.blockers.join("，")}）` : ""}，暂缓操作。`;
  } else if ((buyDiv || reduceDiv) && (div.confirmed !== true || !(requestedDiv > 0))) {
    divReason = "红利低波动作等待有效确认。";
  } else if (buyDiv) {
    const room = Math.max(0, divCapInPool - curDiv);
    targetDiv = curDiv + Math.min(requestedDiv, room);
    moveDiv = Math.min(requestedDiv, room, maxStep);
    divReason = moveDiv >= 0.02 - 1e-9
      ? `红利低波触发${div.decision}。下单前核对最近一笔成交，同向建议间隔至少 5 个交易日。`
      : "红利持仓已接近买入上限，本次维持现仓。";
  } else if (reduceDiv && tactical === null) {
    divReason = "红利减仓已触发。填写红利持仓中的战术仓市值或比例后，生成减仓金额。";
  } else if (reduceDiv) {
    const core = curDiv - tactical;
    const availableCut = tactical + (coreReview ? Math.max(0, core - divCoreFloorInPool) : 0);
    moveDiv = -Math.min(requestedDiv, availableCut, maxStep);
    targetDiv = curDiv + moveDiv;
    if (moveDiv < 0) {
      divReason = coreReview
        ? `核心仓降档复核已确认，先减战术仓，核心仓保护线为总池 ${(divCoreFloorInPool * 100).toFixed(1)}%。`
        : "战术减仓已确认，减仓金额以填写的战术仓余额为上限。";
      divReason += " 下单前核对最近一笔成交，同向建议间隔至少 5 个交易日。";
    } else {
      divReason = "可减仓位为 0%，维持现仓。";
    }
  } else if (hCode === "valuation_high_watch") {
    divReason = "红利低波 PE 处于历史高分位，维持现仓观察。";
  } else {
    divReason = `红利低波当前状态「${div.decision || "持有"}」，维持现仓（防误杀保护）。`;
  }

  const cooling = (asset, move) => cooldown[asset]?.[Math.sign(move)] ?? null;
  if (moveHs !== 0 && cooling("hs300", moveHs)) {
    hsReason = cooling("hs300", moveHs);
    moveHs = 0;
  }
  if (moveDiv !== 0 && cooling("h30269", moveDiv)) {
    divReason = cooling("h30269", moveDiv);
    moveDiv = 0;
  }

  // Preserve the reserve on new buys. A drift above a limit is surfaced as a risk review.
  if (curHs > maxHs + 1e-9 || curDiv > maxDiv + 1e-9) {
    reasons.push("实仓高于单资产配置上限，请复核持仓风险。");
  }
  if (moveDiv > 0 && moveDiv < 0.02 - 1e-9) moveDiv = 0;
  const cashAfterSells = cashOnly ? liquidCash : liquidCash - Math.min(0, moveHs) - Math.min(0, moveDiv);
  const buyRoom = Math.max(0, cashAfterSells - (1 - maxTotal));
  const proposedBuys = Math.max(0, moveHs) + Math.max(0, moveDiv);
  const capTrimmed = proposedBuys > buyRoom + 1e-9;
  if (capTrimmed) {
    const keepRatio = buyRoom / proposedBuys;
    if (moveHs > 0) moveHs *= keepRatio;
    if (moveDiv > 0) moveDiv *= keepRatio;
    if (moveDiv > 0 && moveDiv < 0.02 - 1e-9) moveDiv = 0;
    reasons.push(`买入额度受现金缓冲线限制（至少保留总池 ${((1 - maxTotal) * 100).toFixed(0)}%）。`);
  }

  let afterHs, afterDiv;
  moveHs = cleanZero(moveHs);
  moveDiv = cleanZero(moveDiv);
  afterHs = clamp(curHs + moveHs, 0, 1);
  afterDiv = clamp(curDiv + moveDiv, 0, 1);
  const afterCash = Math.max(0, 1 - afterHs - afterDiv);
  const netMove = cleanZero(moveHs + moveDiv);
  const afterLiquid = Math.max(0, liquidCash - netMove);
  if (afterHs + afterDiv > maxTotal + 1e-9) {
    reasons.push(`调整后总权益仍高于 ${(maxTotal * 100).toFixed(0)}%，请复核风险。`);
  }

  // ---- 4. Cross-sleeve funding flow guidance ----
  let crossFunded = 0;
  let fundingText = "本次无需跨池划转资金，继续保持双资产与现金缓冲。";
  if (!cashOnly && ((moveHs > 0 && moveDiv < 0) || (moveHs < 0 && moveDiv > 0))) {
    const buyAmt = moveHs > 0 ? moveHs : moveDiv;
    const sellAmt = Math.abs(moveHs < 0 ? moveHs : moveDiv);
    crossFunded = Math.min(buyAmt, sellAmt);
    const seller = moveHs < 0 ? "沪深300" : "红利低波";
    const buyer = moveHs > 0 ? "沪深300" : "红利低波";
    const cashPart = cleanZero(buyAmt - sellAmt);
    const crossMoney = capital === null ? "" : `（约 ${(capital * crossFunded).toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 元）`;
    fundingText = `先卖出${seller}，确认资金可用后，预计有 ${(crossFunded * 100).toFixed(1)}%${crossMoney} 可用于${buyer}加仓${cashPart > 0 ? `，差额 ${(cashPart * 100).toFixed(1)}% 由现金池补足` : cashPart < 0 ? `，剩余 ${(Math.abs(cashPart) * 100).toFixed(1)}% 回流现金缓冲池` : ""}。`;
  } else if (cashOnly && Math.max(moveHs, moveDiv) > 0 && Math.min(moveHs, moveDiv) < 0) {
    fundingText = "盘中买入测算仅使用现有现金，分别核对两项金额。";
  } else if (netMove > 0) {
    fundingText = `资金来源：从权益预留现金池动用 ${(netMove * 100).toFixed(1)}%${capital === null ? "" : `（约 ${(capital * netMove).toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 元）`}，调整后仍保留 ${(afterLiquid * 100).toFixed(1)}% 现金缓冲。`;
  } else if (netMove < 0) {
    fundingText = `资金去向：减仓回笼 ${(Math.abs(netMove) * 100).toFixed(1)}%${capital === null ? "" : `（约 ${(capital * Math.abs(netMove)).toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 元）`} 进入权益现金池，现金缓冲升至 ${(afterLiquid * 100).toFixed(1)}%。`;
  }

  return {
    valid: true,
    capital,
    current: { hs300: curHs, h30269: curDiv, equity: curHs + curDiv, cash: curCash, availableCash: liquidCash },
    targets: { hs300: targetHs, h30269: targetDiv },
    moves: { hs300: moveHs, h30269: moveDiv, net: netMove, crossFunded },
    after: { hs300: afterHs, h30269: afterDiv, equity: afterHs + afterDiv, cash: afterCash, availableCash: afterLiquid },
    amounts: capital === null ? null : {
      curHs: capital * curHs,
      curDiv: capital * curDiv,
      curCash: capital * curCash,
      moveHs: capital * moveHs,
      moveDiv: capital * moveDiv,
      afterHs: capital * afterHs,
      afterDiv: capital * afterDiv,
      afterCash: capital * afterCash,
      crossFunded: capital * crossFunded,
    },
    budgets: {
      baseHs, baseDiv, maxHs, maxDiv, maxTotal,
      effHs: effHsBudget, effDiv: effDivBudget,
      idleHs, idleDiv,
    },
    factors: { hs300: hsFactor, h30269: divFactor },
    sleeveReasons: { hs300: hsReason, h30269: divReason },
    hsCanAct: moveHs !== 0,
    divCanAct: moveDiv !== 0,
    canAct: moveHs !== 0 || moveDiv !== 0,
    capTrimmed,
    fundingText,
    reasons,
  };
}
