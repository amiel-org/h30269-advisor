import { calculatePortfolioPosition } from "/static/portfolio-position.js";
import { $, $$, h, pct, day, num, stamp, store, getJson, roll, viewTransition, toast, reveal, initFestive } from "/static/v2/desk.js";
import { COOLDOWN_SESSIONS, chinaDay, cooldownText, hs300PortfolioView, liveHs300Usable, liveQuoteUsable, observedSessions, recentSameDirection } from "/static/v2/decision.js";
import { applyPortfolioFills, portfolioAmounts, samePortfolioAmounts } from "/static/v2/portfolio-ledger.js";

const festive = initFestive();
const money = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format;

const ASSET = { hs300: "沪深300", h30269: "红利低波" };
const WINDOW_KEYS = ["full", "10y", "5y"];
const WINDOW_LABEL = { full: "全历史", "10y": "近10年", "5y": "近5年" };

// Mirrored from the repository configuration so the page never invents rules.
const LADDER = [
  { min: 70, exposure: 0 }, { min: 60, exposure: 0.125 }, { min: 50, exposure: 0.375 },
  { min: 40, exposure: 0.625 }, { min: 30, exposure: 0.875 }, { min: 0, exposure: 1 },
]; // hs300/config.json allocation.pe_ladder
const FIXTURE = new URLSearchParams(location.search).get("fixture") === "1";
const BOOK_KEY = FIXTURE ? "v2.portfolioBook.fixture" : "v2.portfolioBook";
const state = { portfolio: null, hs300: null, mode: "close", liveAvailable: false, failed: false, error: "", busy: false, sheet: null, freshness: "" };
const inputs = { hs: $("#inHs"), div: $("#inDiv"), cash: $("#inCash"), pending: $("#inPending"), tac: $("#inTac") };

function legacyTrades() {
  const trades = FIXTURE ? [] : store.get("v2.executions", []);
  return Array.isArray(trades) ? trades : [];
}

function readBook() {
  const stored = store.get(BOOK_KEY, null);
  if (stored?.positions && Array.isArray(stored.trades)) return stored;
  return {
    positions: FIXTURE ? { hs: 0, div: 0, cash: null, tac: null } : {
      hs: store.get("v2.hs300", 0), div: store.get("v2.h30269", 0), cash: store.get("v2.cash", null),
      tac: store.get("v2.divTac", null) || null,
    },
    trades: legacyTrades(),
  };
}

function writeBook(book) {
  try {
    localStorage.setItem(BOOK_KEY, JSON.stringify(book));
    return true;
  } catch {
    toast("浏览器无法保存这次更改。请检查本地存储后重试。");
    return false;
  }
}

const readInputs = () => Object.fromEntries(Object.entries(inputs)
  .map(([key, el]) => [key, el.value.trim() === "" ? (key === "hs" || key === "div" || key === "pending" ? 0 : null) : Number(el.value)]));
const writeInputs = (values) => {
  for (const [key, el] of Object.entries(inputs)) {
    el.value = values[key] == null || (key === "pending" && values[key] === 0) ? "" : String(values[key]);
  }
};
writeInputs(readBook().positions);

function fixtureHs300(portfolio) {
  const s = portfolio.sleeves.hs300;
  return {
    as_of: s.as_of,
    quality: { actionable: s.can_decide === true, analysis_available: s.available !== false },
    windows: s.windows,
    consensus: { agreed: s.agreed, exposure: s.consensus_exposure, min_exposure: s.window_min, max_exposure: s.window_max },
    execution: s.execution, reentry_repair: s.reentry_repair,
    price_index: { level: s.price }, pe: s.pe, erp: s.erp, pe_percentile: s.pe_percentile, erp_percentile: s.erp_percentile,
    analysis: null,
  };
}

function dataFor(mode) {
  if (state.failed || !state.portfolio || !state.hs300) return null;
  const base = state.portfolio;
  const hs300 = { ...base.sleeves.hs300, ...hs300PortfolioView(state.hs300, mode, { fixture: FIXTURE }) };
  let dividend = base.sleeves.h30269;
  if (dividend.quote_status === "盘中") {
    const reason = mode === "close" ? "当前为盘中估算，等待收盘数据"
      : !liveQuoteUsable(dividend.as_of, dividend.quote_time) ? "红利盘中报价已过期，等待刷新" : null;
    if (reason) dividend = { ...dividend, blocked: true, blockers: [...(dividend.blockers || []), reason] };
  }
  return { ...base, sleeves: { hs300, h30269: dividend } };
}

function compute(data) {
  const amounts = portfolioAmounts(readInputs());
  if (amounts.error) return { ok: false, empty: amounts.empty, why: amounts.error };
  const { value: v, total } = amounts;
  if (!data) return { ok: false, why: "行情尚未就绪。", v, total };
  const sessions = observedSessions(state.hs300);
  const trades = readBook().trades;
  const required = data.config?.rebalance?.cooldown_trading_days ?? COOLDOWN_SESSIONS;
  const cooldown = {};
  for (const asset of Object.keys(ASSET)) {
    cooldown[asset] = {};
    for (const direction of [1, -1]) {
      const status = recentSameDirection(trades, asset, direction, sessions, required);
      if (status) cooldown[asset][direction] = cooldownText(status);
    }
  }
  const plan = calculatePortfolioPosition(data, v.hs / total * 100, v.div / total * 100, String(total), {
    divTacticalPctText: v.tac === null ? "" : String(v.tac / total * 100),
    cooldown, cashOnly: state.mode === "live", availableCash: v.cash / total,
  });
  if (!plan.valid) return { ok: false, why: plan.reason, v, total };
  const moves = [["hs300", "moveHs"], ["h30269", "moveDiv"]]
    .map(([asset, key]) => ({ asset, name: ASSET[asset], move: plan.moves[asset], amount: plan.amounts[key] }))
    .filter((m) => Math.abs(m.move) > 1e-9)
    .sort((left, right) => Number(left.move > 0) - Number(right.move > 0));
  return { ok: true, plan, v, total, moves };
}

function signalLine(data) {
  const hs = data.sleeves.hs300;
  const rep = hs.reentry_repair || {};
  const hsText = rep.ready
    ? `沪深300 仓位不超过 ${pct(rep.flat_threshold, 0)} 时可补首档至 ${pct(rep.target_exposure)}`
    : hs.agreed ? `沪深300 目标 ${pct(hs.consensus_exposure)}` : "沪深300 三窗口分歧，维持现仓";
  return `${state.mode === "live" ? `按 ${hs.time || "当前"} 报价` : `按 ${day(hs.as_of)} 收盘`}：${hsText}；红利低波 ${data.sleeves.h30269.decision}。`;
}

function buildReasons(r, data) {
  const hs = data.sleeves.hs300;
  const dv = data.sleeves.h30269;
  const items = [];
  if (state.mode === "live") items.push({ n: "参", name: "盘中", text: `按 ${hs.time || "当前"} 报价估算。下单前核对收盘决策。` });
  items.push({ n: 1, name: "沪深300", text: r.plan?.sleeveReasons.hs300 || (hs.can_decide ? signalLine(data) : "等待有效收盘数据。") });
  items.push({ n: 2, name: "红利低波", text: r.plan?.sleeveReasons.h30269 || dv.reason || dv.decision });
  if (r.ok) {
    const p = r.plan;
    const buffer = 1 - p.budgets.maxTotal;
    items.push({ n: 3, name: "现金", text: `调整后可用现金 ${pct(p.after.availableCash)}，${p.after.availableCash >= buffer - 1e-9 ? `达到 ${pct(buffer, 0)} 预留线` : `低于 ${pct(buffer, 0)} 预留线，请核对`}（费用在实际成交时扣除）。` });
    if (p.moves.crossFunded > 0 || p.capTrimmed) items.push({ n: "!", warn: true, name: "资金", text: [...p.reasons, p.fundingText].join(" ") });
    else if (p.reasons.length) items.push({ n: "!", warn: true, name: "仓位", text: p.reasons.join(" ") });
  }
  return items;
}

function setBar(bar, w) {
  bar.querySelector(".hs").style.width = pct(w.hs300);
  bar.querySelector(".dv").style.width = pct(w.h30269);
  bar.querySelector(".cash").style.width = pct(w.cash);
}

function renderAction(r, data) {
  const live = state.mode === "live";
  let stateName = "empty";
  let what = "填入仓位，给出今日动作";
  let chip = "待填仓位";
  let amount = null;
  let sub = r.why || signalLine(data);
  if (!r.ok && !r.empty) {
    stateName = "error";
    what = "仓位数字有误";
    chip = "请检查";
    sub = r.why;
  } else if (r.ok && !r.moves.length) {
    const p = r.plan;
    stateName = "hold";
    what = live ? "暂无盘中调整参考" : "当前无可执行建议";
    chip = "维持现仓";
    if (!data.sleeves.hs300.can_decide && data.sleeves.h30269.blocked) chip = "等待数据";
    sub = `沪深300 ${pct(p.current.hs300)} · 红利低波 ${pct(p.current.h30269)} · 可用现金 ${pct(p.current.availableCash)}${r.v.pending > 0 ? ` · 待到账 ${money(r.v.pending)} 元` : ""}`;
  } else if (r.ok) {
    const p = r.plan;
    const m = r.moves[0];
    stateName = m.move > 0 ? "buy" : "sell";
    chip = live ? "盘中测算" : p.moves.crossFunded > 0 ? "先卖后买" : "收盘计划";
    what = `${live ? "测算 " : ""}${m.name} ${m.move > 0 ? "买入" : "卖出"}`;
    amount = Math.abs(m.amount);
    const rest = r.moves.slice(1).map((x) => `${x.name} ${x.move > 0 ? "买入" : "卖出"} ${money(Math.abs(x.amount))} 元`).join("；");
    sub = `调整后 沪深300 ${pct(p.after.hs300)} · 红利低波 ${pct(p.after.h30269)} · 可用现金 ${pct(p.after.availableCash)}${rest ? `。${p.moves.crossFunded > 0 ? "卖出资金可用后，再" : "另有"}${rest}` : ""}`;
  }
  const el = $("#action");
  el.dataset.state = stateName;
  el.dataset.mode = state.mode;
  $("#chip").textContent = chip;
  $("#eyebrow").textContent = live
    ? `盘中参考 · 报价 ${day(data.sleeves.hs300.as_of)} ${data.sleeves.hs300.time || ""}`
    : `收盘决策 · ${day(data.sleeves.hs300.as_of)} 收盘`;
  $("#what").textContent = what;
  $("#amount").hidden = $("#unit").hidden = amount === null;
  if (amount !== null) roll($("#amount"), amount, { format: money });
  $("#sub").textContent = sub;
  $("#bars").hidden = !r.ok;
  if (r.ok) {
    setBar($("#barNow"), r.plan.current);
    setBar($("#barAfter"), r.plan.after);
    $("#nowCash").textContent = pct(r.plan.current.availableCash);
    $("#afterCash").textContent = pct(r.plan.after.availableCash);
    $("#lgHs").textContent = `${pct(r.plan.current.hs300)} → ${pct(r.plan.after.hs300)}`;
    $("#lgDv").textContent = `${pct(r.plan.current.h30269)} → ${pct(r.plan.after.h30269)}`;
  }
  $("#reasons").replaceChildren(...buildReasons(r, data).map((item) => h("li", { class: item.warn ? "warn" : null },
    h("span", { class: "ico", text: String(item.n) }),
    h("div", {}, h("b", { text: item.name }), `：${item.text}`))));
  $("#actionRow").hidden = Boolean(portfolioAmounts(readInputs()).error);
  $("#exec").hidden = true;
  $("#mbText").textContent = amount === null ? what : `${what} ${money(amount)} 元`;
}

function renderExecLog() {
  const { trades } = readBook();
  const describe = (entry) => entry.items.map((item) => {
    const actual = `${ASSET[item.asset]} ${item.amount > 0 ? "买入" : "卖出"} ${money(Math.abs(item.amount))} 元`;
    const fee = item.fee > 0 ? `，费用 ${money(item.fee)} 元` : "";
    const pending = item.pending_proceeds > 0 ? `，记账时待到账 ${money(item.pending_proceeds)} 元` : "";
    const suggested = item.suggested_amount;
    const difference = Number.isFinite(suggested) && Math.abs(suggested - item.amount) >= 0.01
      ? `（${item.mode === "live" ? "盘中测算" : "原计划"} ${suggested > 0 ? "买入" : "卖出"} ${money(Math.abs(suggested))} 元）` : "";
    return actual + fee + pending + difference;
  }).join("，");
  const label = (entry) => entry.trade_date || chinaDay(entry.t) || stamp(entry.t);
  $("#execLog").replaceChildren(...(trades.length
    ? trades.slice(-5).reverse().map((entry) => h("li", {}, h("span", { text: label(entry) }),
      h("span", { class: "num", text: describe(entry) })))
    : [h("li", {}, h("span", { text: "还没有执行记录" }))]));
  const last = trades.at(-1);
  $("#lastChange").textContent = last ? `最近记录的成交日 ${label(last)}` : "";
  const line = $("#lastExec");
  line.hidden = !last;
  $("#clearLog").disabled = !trades.length;
  if (last) {
    line.replaceChildren(h("span", { text: `已记录 ${label(last)} ${describe(last)}` }),
      h("button", { class: "link", type: "button", id: "undo", text: "撤销这一条" }));
    $("#undo").addEventListener("click", undoLast);
  }
}

function renderEvidence(data) {
  const hs = data.sleeves.hs300;
  const dv = data.sleeves.h30269;
  const live = state.mode === "live";
  const fact = (label, value, small) => h("div", {}, h("dt", { text: label }),
    h("dd", { class: "num" }, value, small ? h("small", { text: small }) : null));
  $("#hsVer").textContent = `${hs.model_version}${live ? " · 盘中" : ""}`;
  const price = Number(hs.price);
  $("#hsFacts").replaceChildren(
    fact(live ? "当前点位" : "收盘点位", Number.isFinite(price) ? price.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "--"),
    fact("PE", hs.pe == null ? "—" : num(hs.pe), hs.pe_percentile == null ? "" : `分位 ${pct(hs.pe_percentile / 100, 1)}`),
    fact("盈利收益率 − 国债", hs.erp == null ? "—" : pct(hs.erp / 100, 2), hs.erp_percentile == null ? "" : `分位 ${pct(hs.erp_percentile / 100, 1)}`),
    fact("回补门槛", hs.reentry_repair?.enabled ? `≤ ${pct(hs.reentry_repair.flat_threshold, 0)}` : "—",
      hs.reentry_repair?.ready ? `首档 ${pct(hs.reentry_repair.target_exposure)}` : ""));
  $("#hsWins").replaceChildren(...WINDOW_KEYS.map((key) => {
    const bar = h("i");
    requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.width = pct(hs.windows[key]?.exposure ?? 0); }));
    return h("div", { class: "row" }, h("span", { text: WINDOW_LABEL[key] }), h("div", { class: "track" }, bar),
      h("span", { class: "num", text: Number.isFinite(hs.windows[key]?.exposure) ? pct(hs.windows[key].exposure) : "—" }));
  }));
  const labels = ["≥70%", "60–70%", "50–60%", "40–50%", "30–40%", "<30%"];
  const pe = hs.windows.full?.pe_percentile ?? 0;
  const index = Math.max(0, LADDER.findIndex((rung) => pe >= rung.min));
  $("#rungs").replaceChildren(h("span", { class: "marker", id: "marker" }),
    ...LADDER.map((rung, i) => h("div", { class: i === index ? "rung on" : "rung" }, h("b", { class: "num", text: pct(rung.exposure) }), labels[i])));
  requestAnimationFrame(() => requestAnimationFrame(() => { $("#marker").style.left = `${(index + 0.5) / LADDER.length * 100}%`; }));

  $("#dvVer").textContent = `${dv.model_version}${dv.quote_status === "盘中" ? " · 盘中" : ""}`;
  $("#dvFacts").replaceChildren(
    fact(dv.quote_status === "盘中" ? "盘中点位" : "收盘点位", Number(dv.close).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), day(dv.as_of)),
    fact("Beta 调整后 40 日差", pct(dv.beta_adjusted_spread_pct / 100, 2), dv.relative_zone),
    fact("PE 分位", pct(dv.pe_percentile / 100, 1), dv.bond_support),
    fact("股息率 − 10 年国债", pct(dv.equity_bond_spread_pct / 100, 2)));
  $("#dvNote").textContent = `${dv.decision}：${dv.reason || ""}`;

  const head = (cells) => h("thead", {}, h("tr", {}, ...cells.map((c) => h("th", { text: c }))));
  const row = (cells) => h("tr", {}, ...cells.map((c, i) => h("td", { class: i ? "num" : null, text: c })));
  $("#winTable").replaceChildren(head(["窗口", "PE 分位", "ERP 分位", "参考仓位"]),
    h("tbody", {}, ...WINDOW_KEYS.map((key) => row([WINDOW_LABEL[key], pct((hs.windows[key]?.pe_percentile ?? 0) / 100, 1),
      pct((hs.windows[key]?.erp_percentile ?? 0) / 100, 1), pct(hs.windows[key]?.exposure ?? 0)]))));
  const bt = state.portfolio.backtest;
  if (bt && !$("#histTable").dataset.ready) {
    const scenarios = [["统一总资金池（研究配比）", bt.unified_v1_core50], ["分池各管各的（50/50）", bt.siloed_50_50_core50],
      ["只用沪深300单策略", bt.standalone_hs300_v25], ["只用红利低波单策略", bt.standalone_h30269_v32],
      ["被动 50/50 再平衡", bt.passive_50_50_rebalanced]];
    $("#histTable").replaceChildren(head(["方案", "年化", "最大回撤", "超额夏普", "调仓次数"]),
      h("tbody", {}, ...scenarios.map(([label, s]) => row([label, pct(s.full.cagr_calendar_pct / 100, 2),
        pct(s.full.max_drawdown_pct / 100, 2), Number(s.full.sharpe).toFixed(2), String(s.trades)]))));
    const { start, end, trading_days: days, daily_return_correlation: correlation } = bt.sample || {};
    if (start && end) $("#histScope").textContent = `指数研究区间 ${day(start)} 至 ${day(end)}，共 ${days} 个交易日。两指数日收益相关系数 ${correlation?.toFixed(2) ?? "—"}。`;
    $("#histTable").dataset.ready = "1";
  }
}

function renderStatus() {
  const live = state.mode === "live";
  const hs = state.hs300;
  $("#statusText").textContent = live
    ? `盘中 ${hs.analysis?.time || ""} · 报价 ${Number(hs.analysis?.price).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `收盘 ${day(hs.as_of)} · ${dataFor("close")?.sleeves.hs300.can_decide ? "已确认" : "待核验"}`;
  $("#statusTag").hidden = !FIXTURE;
  const liveButton = $(".mode [data-mode=live]");
  liveButton.disabled = !state.liveAvailable;
  liveButton.title = state.liveAvailable ? "" : "非交易时段或报价不可用";
  for (const button of $$(".mode [data-mode]")) button.setAttribute("aria-selected", String(button.dataset.mode === state.mode));
}

function renderFailure() {
  const el = $("#action");
  el.dataset.state = "error";
  el.dataset.mode = state.mode;
  $("#chip").textContent = state.failed ? "数据未就绪" : "加载中";
  $("#eyebrow").textContent = "今日动作";
  $("#what").textContent = state.failed ? "数据加载失败" : "正在加载数据";
  $("#amount").hidden = $("#unit").hidden = true;
  $("#sub").textContent = state.failed ? `${state.error}。点右上角刷新重试。` : "正在读取收盘与盘中数据…";
  $("#bars").hidden = true;
  $("#actionRow").hidden = Boolean(portfolioAmounts(readInputs()).error);
  $("#exec").hidden = true;
  $("#reasons").replaceChildren();
  $("#mbText").textContent = state.failed ? "数据加载失败" : "加载中";
}

function freshness() {
  const close = dataFor("close");
  const live = dataFor("live");
  return JSON.stringify([liveHs300Usable(state.hs300), close?.sleeves.hs300.can_decide, live?.sleeves.h30269.blocked]);
}

function render() {
  state.sheet = null;
  state.freshness = freshness();
  state.liveAvailable = !state.failed && liveHs300Usable(state.hs300);
  if (state.mode === "live" && !state.liveAvailable) state.mode = "close";
  const data = dataFor(state.mode);
  if (data) {
    renderAction(compute(data), data);
    renderEvidence(data);
    renderStatus();
  } else {
    renderFailure();
    $("#statusText").textContent = state.failed ? "行情刷新失败" : "正在读取行情";
    $(".mode [data-mode=live]").disabled = true;
    for (const button of $$(".mode [data-mode]")) button.setAttribute("aria-selected", String(button.dataset.mode === state.mode));
  }
  renderExecLog();
}

async function load({ announce = false } = {}) {
  if (state.busy) return;
  state.busy = true;
  $("#refresh").disabled = true;
  try {
    if (FIXTURE) {
      const portfolio = await getJson("/static/v2/fixtures/portfolio-dashboard.json");
      state.portfolio = portfolio;
      state.hs300 = fixtureHs300(portfolio);
    } else {
      const [portfolio, hs300] = await Promise.all([getJson("/api/portfolio/dashboard"), getJson("/api/hs300/dashboard")]);
      state.portfolio = portfolio;
      state.hs300 = hs300;
    }
    state.failed = false;
    state.error = "";
    if (announce) toast(`已刷新 · ${state.mode === "live" ? `报价 ${state.hs300.analysis.time}` : `收盘 ${day(state.hs300.as_of)}`}`);
  } catch (error) {
    state.failed = true;
    state.error = error?.message || String(error);
  } finally {
    state.busy = false;
    $("#refresh").disabled = false;
    render();
  }
}

function execSheet(positions, advice, data) {
  const divBudget = advice.plan?.budgets.effDiv ?? data?.config?.base_weights?.h30269 ?? 0.5;
  const tacticalCap = data?.config?.reference_bands?.h30269?.tactical_cap ?? 0.3;
  const tacticalLimit = positions.total * divBudget * tacticalCap;
  const date = h("input", { type: "date", max: chinaDay(), "aria-label": "成交日期", required: "" });
  date.value = chinaDay();
  const summary = h("p", { class: "exec-amt num", "aria-live": "polite" });
  const assets = Object.keys(ASSET).sort((left, right) =>
    Number(!advice.moves?.some((m) => m.asset === left)) - Number(!advice.moves?.some((m) => m.asset === right)));
  const rows = assets.map((asset) => {
    const move = advice.moves?.find((m) => m.asset === asset);
    const direction = h("select", { "aria-label": `${ASSET[asset]} 成交方向` },
      h("option", { value: "1", text: "买入" }), h("option", { value: "-1", text: "卖出" }));
    direction.value = move?.move < 0 ? "-1" : "1";
    const amount = h("input", { class: "exec-amount", inputmode: "decimal", placeholder: "实际成交额", "aria-label": `${ASSET[asset]} 实际成交额` });
    const fee = h("input", { inputmode: "decimal", placeholder: "费用（元）", "aria-label": `${ASSET[asset]} 费用` });
    const proceedsAvailable = h("input", { type: "checkbox" });
    const settlement = h("label", { class: "hint" }, proceedsAvailable, " 卖出款已可用");
    settlement.hidden = direction.value !== "-1";
    const label = move ? `${state.mode === "live" ? "测算" : "计划"} ${move.move > 0 ? "买入" : "卖出"} ${money(Math.abs(move.amount))} 元` : "可记录实际成交";
    const row = h("div", { class: "exec-row", "data-asset": asset },
      h("div", { class: "exec-what" }, h("b", { text: ASSET[asset] }), h("span", { text: label })),
      h("div", { class: "exec-controls" }, direction, h("div", { class: "field" }, amount, h("i", { text: "元" })), h("div", { class: "field" }, fee), settlement));
    return { asset, move, direction, amount, fee, proceedsAvailable, settlement, row };
  });
  function readNext() {
    if (!date.value || date.value > chinaDay()) return { error: "请输入已经发生的成交日期。" };
    const fills = rows.filter((row) => row.amount.value.trim() || row.fee.value.trim()).map((row) => ({
      asset: row.asset, direction: Number(row.direction.value), amount: Number(row.amount.value),
      fee: Number(row.fee.value), suggested_amount: row.move?.amount ?? null, proceedsAvailable: row.proceedsAvailable.checked,
    }));
    return { ...applyPortfolioFills(positions.value, fills, { tacticalLimit }), trade_date: date.value };
  }
  function update() {
    const result = readNext();
    if (result.pending || result.error) {
      summary.textContent = result.error || "只填写已经成交的项目。";
      return;
    }
    const { next, total } = result;
    const buffer = 1 - (advice.plan?.budgets.maxTotal ?? 0.9);
    const cash = next.cash / total;
    summary.textContent = `记账后 沪深300 ${pct(next.hs / total)} · 红利低波 ${pct(next.div / total)} · 现金 ${money(next.cash)} 元（${pct(cash)}）`;
    if (next.pending > 0) summary.textContent += ` · 待到账 ${money(next.pending)} 元`;
    if (cash < buffer - 1e-9) summary.textContent += `。现金低于 ${pct(buffer, 0)} 预留线。`;
    if (result.coreSold > 0) summary.textContent += `。本次卖出含红利核心仓 ${money(result.coreSold)} 元。`;
    if (result.unknownTactical) summary.textContent += "。红利战术仓待核对填写。";
    else if (result.items.some((item) => item.asset === "h30269")) summary.textContent += `。其中红利战术仓 ${money(next.tac)} 元。`;
  }
  for (const row of rows) {
    row.direction.addEventListener("change", () => {
      row.settlement.hidden = row.direction.value !== "-1";
      row.proceedsAvailable.checked = false;
      update();
    });
    row.proceedsAvailable.addEventListener("change", update);
    row.amount.addEventListener("input", update);
    row.fee.addEventListener("input", update);
  }
  date.addEventListener("change", update);
  $("#execRows").replaceChildren(h("label", { class: "hint" }, "成交日期 ", date), ...rows.map((row) => row.row), summary);
  update();
  return { readNext, focus: () => rows[0].amount.focus(), positions: positions.value, book: JSON.stringify(readBook()), mode: state.mode };
}

function openExec() {
  const positions = portfolioAmounts(readInputs());
  if (positions.error) return;
  clearTimeout(timer);
  const data = dataFor(state.mode);
  state.sheet = execSheet(positions, compute(data), data);
  $("#exec").hidden = false;
  $("#actionRow").hidden = true;
  state.sheet.focus();
}

function recordExecution() {
  if (!state.sheet) return;
  const book = readBook();
  const current = portfolioAmounts(readInputs());
  if (JSON.stringify(book) !== state.sheet.book || !samePortfolioAmounts(current.value, state.sheet.positions)) {
    toast("持仓或成交记录有变动，请重新打开记账表。", $("#exec"));
    return;
  }
  const result = state.sheet.readNext();
  if (result.pending || result.error) {
    toast(result.error || "请填写一笔实际成交金额。", $("#exec"));
    return;
  }
  const entry = {
    t: Date.now(), trade_date: result.trade_date, before: result.before, after: result.next,
    items: result.items.map((item) => ({ ...item, mode: state.sheet.mode })),
  };
  if (!writeBook({ positions: result.next, trades: [...book.trades, entry] })) return;
  writeInputs(result.next);
  render();
  festive.celebrate("已记录成交");
}

function undoLast() {
  const book = readBook();
  const last = book.trades.at(-1);
  if (!last) return;
  const current = portfolioAmounts(readInputs());
  if (!samePortfolioAmounts(current.value, last.after) && !confirm("当前持仓和这笔成交后的记录不同。仍要恢复到成交前的金额？")) return;
  if (!writeBook({ positions: last.before, trades: book.trades.slice(0, -1) })) return;
  writeInputs(last.before);
  render();
  toast("已撤销上一条成交");
}

let timer;
for (const el of Object.values(inputs)) {
  el.addEventListener("input", () => {
    clearTimeout(timer);
    const before = JSON.stringify(readBook());
    timer = setTimeout(() => {
      const book = readBook();
      if (before !== JSON.stringify(book)) return;
      const snapshot = portfolioAmounts(readInputs());
      if (!snapshot.error) writeBook({ ...book, positions: snapshot.value });
      render();
    }, 220);
  });
}
$("#form").addEventListener("submit", (event) => event.preventDefault());
window.addEventListener("storage", (event) => {
  if (event.key !== BOOK_KEY) return;
  clearTimeout(timer);
  writeInputs(readBook().positions);
  render();
});
setInterval(() => {
  if (state.sheet || !state.hs300 || state.failed) return;
  if (state.freshness !== freshness()) render();
}, 30_000);

for (const button of $$(".mode [data-mode]")) {
  button.addEventListener("click", () => {
    if (button.disabled || button.dataset.mode === state.mode) return;
    state.mode = button.dataset.mode;
    viewTransition(render);
  });
}
$("#execBtn").addEventListener("click", openExec);
$("#execCancel").addEventListener("click", () => { $("#exec").hidden = true; render(); });
$("#exec").addEventListener("submit", (event) => { event.preventDefault(); recordExecution(); });
$("#clearLog").addEventListener("click", () => {
  const book = readBook();
  if (!book.trades.length || !confirm("清空本机成交记录会重置同向冷却。当前持仓金额将保留。确认清空？")) return;
  if (writeBook({ ...book, trades: [] })) render();
});
$("#refresh").addEventListener("click", () => load({ announce: true }));
$("#mbBtn").addEventListener("click", () => {
  $("#position").scrollIntoView({ behavior: "smooth", block: "start" });
  inputs.hs.focus();
});
for (const tab of $$("[role=tab][data-tab]")) {
  tab.addEventListener("click", () => {
    const target = tab.dataset.tab;
    viewTransition(() => {
      for (const other of $$("[role=tab][data-tab]")) other.setAttribute("aria-selected", String(other === tab));
      $("#tab-windows").hidden = target !== "windows";
      $("#tab-history").hidden = target !== "history";
    });
  });
}
document.addEventListener("visibilitychange", () => document.body.classList.toggle("paused", document.hidden));
if ("IntersectionObserver" in window) {
  // The floating bar is only useful once the action card has scrolled away.
  new IntersectionObserver(([entry]) => $("#mobilebar").classList.toggle("away", entry.isIntersecting), { threshold: 0.35 })
    .observe($("#action"));
}

render();
load();
reveal();
