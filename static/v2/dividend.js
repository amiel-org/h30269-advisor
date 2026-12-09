import { calculateH30269Position } from "/static/h30269-position.js";
import {
  $, $$, h, money, pct, day, num, store, getJson, stamp, logRows,
  bindAmbient, bindMobileBar, roll, viewTransition, toast, reveal, initFestive,
} from "/static/v2/desk.js";
import { chinaDay, cooldownText, observedSessions, recentSameDirection, liveQuoteUsable } from "/static/v2/decision.js";
import { renderChart } from "/static/v2/chart.js";

const festive = initFestive();
const KEYS = { current: "v2.h30269.current", tactical: "v2.h30269.tactical", budget: "v2.h30269.budget", exec: "v2.h30269.exec" };
const CORE_CAP = 0.70;
const TACTICAL_CAP = 0.30;
const HEAVY_LINE = 0.80;
const CORE_FLOOR = 0.45; // static/h30269-position.js

const state = { payload: null, failed: false, error: "", busy: false, range: 132, chartSig: "", sheet: null };
const inputs = { current: $("#inCurrent"), tactical: $("#inTactical"), budget: $("#inBudget") };
for (const [key, el] of Object.entries(inputs)) {
  const saved = store.get(KEYS[key], null);
  if (saved !== null) el.value = String(saved);
}
const readInputs = () => ({
  current: inputs.current.value.trim() === "" ? null : Number(inputs.current.value),
  tactical: inputs.tactical.value.trim() === "" ? null : Number(inputs.tactical.value),
  budget: inputs.budget.value.trim() === "" ? null : Number(inputs.budget.value),
});
const saveInputs = () => {
  const v = readInputs();
  for (const key of Object.keys(inputs)) store.set(KEYS[key], v[key]);
};
const result = () => state.payload?.result || {};
const metrics = () => result().metrics || {};
const evaluation = () => result().evaluation || {};

function compute() {
  const v = readInputs();
  if (v.current === null || v.tactical === null) return { ok: false, empty: true, v };
  if (![v.current, v.tactical].every((n) => Number.isFinite(n) && n >= 0 && n <= 100) || v.tactical > v.current) {
    return { ok: false, why: "仓位请填 0–100，且战术仓不能大于总仓位。", v };
  }
  if (v.budget !== null && (!Number.isFinite(v.budget) || v.budget <= 0)) return { ok: false, why: "资金池金额需大于 0，或留空只看比例。", v };
  const plan = calculateH30269Position(result(), String(v.current), String(v.tactical), v.budget === null ? "" : String(v.budget));
  if (!plan.valid) return { ok: false, why: plan.reason, v };
  const provisional = metrics().quote_status === "盘中" ? metrics().trade_date : null;
  const closingDates = (state.payload?.chart?.candles || []).filter((row) => row.time !== provisional).map((row) => row.time);
  const cooldown = recentSameDirection(store.get(KEYS.exec, []), "h30269", Math.sign(plan.move), observedSessions(null, closingDates));
  return { ok: true, plan, v, cooldown };
}

function describe(r) {
  if (!r.ok) {
    return { state: r.empty ? "empty" : "error", what: r.empty ? "填入仓位，给出今日动作" : "仓位数字有误",
      chip: r.empty ? "待填仓位" : "请检查", amount: null, sub: r.empty ? `${evaluation().decision || ""}。${evaluation().reason || ""}` : r.why };
  }
  const p = r.plan;
  if (r.cooldown) return { state: "wait", what: "同向冷却中", chip: "等待收盘", amount: null, sub: cooldownText(r.cooldown) };
  if (Math.abs(p.move) < 1e-9) {
    return { state: "hold", what: "今天不动", chip: "维持现仓", amount: null, sub: `总仓位 ${pct(p.current)} · 战术仓 ${pct(p.tactical)} · 现金 ${pct(1 - p.current)}` };
  }
  const amount = r.v.budget === null
    ? { value: Math.abs(p.move) * 100, unit: "个百分点", text: (Math.abs(p.move) * 100).toFixed(1) }
    : { value: Math.abs(p.moveAmount), unit: "元", text: money(Math.abs(p.moveAmount)) };
  const target = result().sources?.target;
  const currentQuote = target?.quote_status !== "盘中" || liveQuoteUsable(metrics().trade_date, target.quote_time);
  const ready = currentQuote && (p.canExecute || p.reviewReady);
  return {
    state: ready && !p.canExecute ? (p.move > 0 ? "buy" : "sell") : "wait",
    what: `${ready && !p.canExecute ? "" : "测算 "}红利低波 ${p.move > 0 ? "买入" : "卖出"}`,
    chip: !ready ? "仅试算" : p.canExecute ? "盘中测算" : "收盘复核",
    amount,
    sub: `执行后 总仓位 ${pct(p.after)} · 战术仓 ${pct(p.tacticalAfter)} · 现金 ${pct(1 - p.after)}${ready ? "" : `；${p.reason}`}`,
  };
}

function buildReasons(r) {
  const m = metrics();
  const ev = evaluation();
  const items = [];
  items.push({ n: 1, name: "信号", text: `${ev.decision || "--"}。${ev.reason || ""}` });
  if (r.ok && !r.cooldown) {
    const p = r.plan;
    items.push({ n: 2, name: "核心与战术", text: `核心仓 ${pct(p.coreAfter)}（上限 70%，保护线 45%），战术仓 ${pct(p.tacticalAfter)}（上限 30%），总仓重仓线 80%。` });
    items.push({ n: 3, name: "现金", text: `调整后现金 ${pct(1 - p.after)}。` });
  } else if (r.cooldown) {
    items.push({ n: "!", warn: true, name: "同向冷却", text: cooldownText(r.cooldown) });
  } else {
    items.push({ n: 2, name: "估值与股债", text: `PE 分位 ${pct((m.pe_percentile ?? 0) / 100, 1)} · ${m.bond_support || "--"} · 股债利差 ${pct((m.equity_bond_spread_pct ?? 0) / 100, 2)}。` });
    items.push({ n: 3, name: "现金", text: "填入后显示调整后的结构。" });
  }
  return items;
}

function renderAction(r) {
  const d = describe(r);
  const m = metrics();
  const el = $("#action");
  el.dataset.state = d.state;
  $("#chip").textContent = d.chip;
  $("#eyebrow").textContent = m.quote_status === "盘中" ? `盘中 · ${m.trade_date}` : `收盘决策 · ${m.trade_date} 收盘`;
  $("#what").textContent = d.what;
  $("#amount").hidden = $("#unit").hidden = d.amount === null;
  if (d.amount) {
    $("#unit").textContent = d.amount.unit;
    roll($("#amount"), d.amount.value, { format: d.amount.unit === "元" ? money : (n) => n.toFixed(1) });
  }
  $("#sub").textContent = d.sub;
  $("#bars").hidden = !r.ok;
  if (r.ok && !r.cooldown) {
    const p = r.plan;
    for (const [bar, core, tactical] of [[$("#barNow"), p.core, p.tactical], [$("#barAfter"), p.coreAfter, p.tacticalAfter]]) {
      bar.querySelector(".hs").style.width = pct(core);
      bar.querySelector(".dv").style.width = pct(tactical);
      bar.querySelector(".cash").style.width = pct(Math.max(0, 1 - core - tactical));
    }
    $("#nowCash").textContent = pct(1 - p.current);
    $("#afterCash").textContent = pct(1 - p.after);
    $("#lgCore").textContent = `${pct(p.core)} → ${pct(p.coreAfter)}`;
    $("#lgTac").textContent = `${pct(p.tactical)} → ${pct(p.tacticalAfter)}`;
  }
  $("#reasons").replaceChildren(...buildReasons(r).map((item) => h("li", { class: item.warn ? "warn" : null },
    h("span", { class: "ico", text: String(item.n) }), h("div", {}, h("b", { text: item.name }), `：${item.text}`))));
  $("#actionRow").hidden = !(r.ok && !r.cooldown && Math.abs(r.plan.move) > 1e-9);
  $("#exec").hidden = true;
  $("#mbText").textContent = d.amount ? `${d.what} ${d.amount.text} ${d.amount.unit}` : d.what;
}

function describeLog(entry) {
  const item = entry.items[0];
  const differs = Number.isFinite(item.suggested_amount) && Math.abs(Math.abs(item.amount) - Math.abs(item.suggested_amount)) >= 1;
  return `红利低波 ${item.amount >= 0 ? "买入" : "卖出"} ${money(Math.abs(item.amount))} 元${differs ? `（建议 ${money(Math.abs(item.suggested_amount))}）` : ""}`;
}

function renderLog() {
  const list = store.get(KEYS.exec, []);
  $("#execLog").replaceChildren(...logRows(list, describeLog));
  const last = list.at(-1);
  $("#lastChange").textContent = last ? `最近记录 ${chinaDay(last.t)}` : "";
  const line = $("#lastExec");
  line.hidden = !last;
  if (last) {
    line.replaceChildren(h("span", { text: `已记录 ${stamp(last.t)} ${describeLog(last)}` }),
      h("button", { class: "link", type: "button", id: "undo", text: "撤销这一条" }));
    $("#undo").addEventListener("click", undoLast);
  }
}

function node(stateName, label, detail, mark) {
  const parts = String(detail ?? "").split(" \u00b7 ").map((part) => part.trim()).filter(Boolean);
  return h("div", { class: `node ${stateName}` },
    h("span", { class: "ico", text: mark, "aria-hidden": "true" }),
    h("div", { class: "node-body" },
      h("b", { text: label }),
      h("div", { class: "node-facts" }, ...parts.map((part) => h("em", { text: part })))));
}

function renderEvidence() {
  const m = metrics();
  const ev = evaluation();
  const fact = (label, value, small) => h("div", {}, h("dt", { text: label }), h("dd", { class: "num" }, value, small ? h("small", { text: small }) : null));
  const signed = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(d)}%` : "--");
  const beta5 = m.beta_windows?.["5y"]?.beta ?? m.beta;
  $("#factsVer").textContent = `${result().model_version || ""} · ${m.trade_date || ""}`;
  $("#facts").replaceChildren(
    fact("红利低波 40 日全收益", signed(m.target_40d_return_pct), "H20269"),
    fact("中证全指 40 日全收益", signed(m.benchmark_40d_return_pct), "H00985"),
    fact("Beta 调整后 40 日差", signed(m.beta_adjusted_spread_pct), m.relative_zone || ""),
    fact("5 年滚动 Beta", num(beta5, 3), m.beta_consensus?.status || ""),
    fact("全收益 MA250 偏离", signed(m.distance_ma250_pct), m.momentum || ""),
    fact("股债利差", signed(m.equity_bond_spread_pct), m.bond_support || ""),
    fact("PE 分位", pct((m.pe_percentile ?? 0) / 100, 1), `PE ${num(m.pe)}`),
    fact("收盘", num(m.close), m.quote_status || ""));
  $("#factsNote").textContent = `信号口径：${m.signal_return_basis === "total_return" ? "全收益指数" : "价格指数"}；40 日基准日 ${m.target_40d_base_date || "--"}。`;

  const adjusted = m.beta_adjusted_spread_pct ?? 0;
  const confirm = m.reduce_confirmation || {};
  const supportGood = ["股债强支撑", "股债有支撑", "中性"].includes(m.bond_support);
  const peBlocked = ev.action_code === "valuation_high_watch" || (m.pe_percentile !== null && m.pe_percentile >= 80 && m.relative_zone !== "强买");
  const buyActive = String(ev.action_code || "").startsWith("buy_");
  const sellActive = String(ev.action_code || "").startsWith("reduce_") || ev.action_code === "reduce_ready";
  const overheat = adjusted >= 7 && Boolean(m.beta_consensus?.robust_overheat);
  const ownGain = m.target_40d_return_pct >= 5 && m.target_120d_return_pct >= (confirm.min_own_120d_return_pct ?? 8) && m.distance_ma250_pct >= 0;
  $("#buyChain").replaceChildren(
    node(m.beta_consensus?.robust_buy && adjusted <= -1 ? "done" : "waiting", "全收益多窗口低估", `调整差 ≤ -1% · 当前 ${signed(adjusted)}`, "1"),
    node(supportGood && !peBlocked ? "done" : "blocked", "股债与 PE 闸门", `${m.bond_support || "--"} · PE 分位 ${pct((m.pe_percentile ?? 0) / 100, 1)}`, "2"),
    node(buyActive ? "action" : "waiting", "分档执行", buyActive ? `计划仓位 +${ev.execution?.pct ?? 0}%` : peBlocked ? "PE 高分位拦截追买" : "等待主信号", "3"));
  $("#reduceChain").replaceChildren(
    node(overheat ? "done" : "waiting", "Beta 过热", `多窗口 ≥ 7% · 当前 ${signed(adjusted)}`, "1"),
    node(ownGain ? "done" : overheat ? "blocked" : "waiting", "自身涨幅与年线", `40 日 ${signed(m.target_40d_return_pct)} · 120 日 ${signed(m.target_120d_return_pct)} · 年线 ${signed(m.distance_ma250_pct)}`, "2"),
    node(confirm.confirmed ? "done" : "waiting", `${confirm.required_closes ?? 2} 日收盘确认`, `${confirm.confirmed_closes ?? 0}/${confirm.required_closes ?? 2} · 最近完整收盘 ${confirm.latest_completed_date || "--"}`, "3"),
    node(sellActive && (ev.execution?.pct ?? 0) > 0 ? "action" : "waiting", "战术仓动作", sellActive && (ev.execution?.pct ?? 0) > 0 ? `减 ${ev.execution.pct}%` : adjusted >= 7 && (ev.execution?.planned_pct ?? 0) > 0 ? `确认后减 ${ev.execution.planned_pct}%` : "当前不执行", "4"));

  $("#gateVer").textContent = `连续 ${confirm.required_closes ?? 2} 个收盘`;
  $("#gates").replaceChildren(
    node(m.beta_consensus?.robust_overheat ? "done" : "waiting", "多窗口调整差 ≥ 7%", `${signed(adjusted)} · ${m.beta_consensus?.status || ""}`, "1"),
    node(m.target_40d_return_pct >= 5 ? "done" : "waiting", "红利自身 40 日 ≥ 5%", signed(m.target_40d_return_pct), "2"),
    node(m.target_120d_return_pct >= (confirm.min_own_120d_return_pct ?? 8) ? "done" : "waiting", `红利自身 120 日 ≥ ${confirm.min_own_120d_return_pct ?? 8}%`, signed(m.target_120d_return_pct), "3"),
    node(m.distance_ma250_pct >= 0 ? "done" : "waiting", "站上 MA250", signed(m.distance_ma250_pct), "4"));
  $("#gateNote").textContent = "四道闸全部通过并连续确认才减战术仓；核心仓只在连续 5 个收盘且估值偏贵时降档，最低保留 45%。";

  const sig = `${state.payload.server_time}|${state.range}`;
  if (sig !== state.chartSig) {
    state.chartSig = sig;
    const c = state.payload.chart || {};
    renderChart($("#chart"), { bars: c.candles || [], ma: { ma20: c.ma20, ma60: c.ma60, ma250: c.ma250 }, range: state.range });
  }
  $("#chartVer").textContent = "H30269 真实日 K";
  $("#chartNote").textContent = `${m.trade_date || ""} 收盘 ${num(m.close)} · 红涨绿跌 · 均线为价格指数的 MA20 / MA60 / MA250`;
  $("#maRow").replaceChildren(...[["ma20", "MA20"], ["ma60", "MA60"], ["ma250", "MA250"]].map(([key, label]) => {
    const value = m[key];
    const diff = value > 0 && m.close > 0 ? (m.close / value - 1) * 100 : null;
    return h("div", { class: "ma-item" }, h("span", { text: label }), h("strong", { class: "num", text: num(value) }),
      h("em", { class: diff === null ? null : diff >= 0 ? "above" : "below", text: diff === null ? "--" : `${diff >= 0 ? "高于" : "低于"} ${Math.abs(diff).toFixed(1)}%` }));
  }));

  const head = (cells) => h("thead", {}, h("tr", {}, ...cells.map((c) => h("th", { text: c }))));
  const row = (cells) => h("tr", {}, ...cells.map((c, i) => h("td", { class: i ? "num" : null, text: c })));
  const s = result().sources || {};
  const sourceRows = [
    ["红利低波 H30269", num(m.close), s.target?.source, m.trade_date, s.target?.cache_status],
    ["红利低波全收益 H20269", num(m.tr_close), s.target_total_return?.source, m.trade_date, s.target_total_return?.cache_status],
    ["中证全指 000985", num(m.benchmark_close), s.benchmark?.source, m.trade_date, s.benchmark?.cache_status],
    ["股息率", pct((m.dividend_yield_pct ?? 0) / 100, 2), s.dividend?.source, s.dividend?.as_of, s.dividend?.status],
    ["10 年国债收益率", pct((m.bond10_pct ?? 0) / 100, 4), s.bond?.source, s.bond?.as_of, s.bond?.status],
  ].filter((r) => r[1] !== "--");
  const statusText = { live: "实时", cache: "缓存" };
  $("#sources").replaceChildren(head(["数据", "最新值", "来源", "日期", "状态"]),
    h("tbody", {}, ...sourceRows.map((r) => row([r[0], r[1], r[2], r[3], statusText[r[4]] || r[4] || "--"]))));

  const history = state.payload.history || [];
  $("#historyVer").textContent = `${history.length} 条记录`;
  $("#history").replaceChildren(head(["生成时间", "交易日", "判定", "调整差", "年线偏离", "置信度"]),
    h("tbody", {}, ...history.slice(-8).reverse().map((x) => row([
      (x.generated_at || "").replace("T", " "), x.trade_date || "--", x.decision || "--",
      signed(x.relative_spread_pct), signed(x.distance_ma250_pct), x.confidence || "--"]))));
}

function renderStatus() {
  const m = metrics();
  $("#statusText").textContent = m.quote_status === "盘中" ? `盘中 · ${m.trade_date}` : `收盘 ${m.trade_date} · 数据已确认`;
}

function renderFailure() {
  const el = $("#action");
  el.dataset.state = "error";
  $("#chip").textContent = state.failed ? "数据未就绪" : "加载中";
  $("#eyebrow").textContent = "今日动作";
  $("#what").textContent = state.failed ? "数据加载失败" : "正在加载数据";
  $("#amount").hidden = $("#unit").hidden = true;
  $("#sub").textContent = state.failed ? `${state.error}。点右上角刷新重试。` : "正在读取红利低波数据…";
  $("#bars").hidden = true;
  $("#actionRow").hidden = true;
  $("#exec").hidden = true;
  $("#reasons").replaceChildren();
  $("#mbText").textContent = state.failed ? "数据加载失败" : "加载中";
}

function render() {
  if (state.failed || !state.payload) {
    renderFailure();
    return;
  }
  renderAction(compute());
  renderLog();
  renderEvidence();
  renderStatus();
}

async function load({ announce = false } = {}) {
  if (state.busy) return;
  state.busy = true;
  $("#refresh").disabled = true;
  try {
    state.payload = await getJson("/api/dashboard");
    state.failed = false;
    state.error = "";
    if (announce) toast(`已刷新 · ${metrics().trade_date || ""}`);
  } catch (error) {
    state.failed = true;
    state.error = error?.message || String(error);
  } finally {
    state.busy = false;
    $("#refresh").disabled = false;
    render();
  }
}

function execSheet(r) {
  const p = r.plan;
  const budget = r.v.budget;
  const suggested = budget === null ? `${Math.abs(p.move * 100).toFixed(1)} 个百分点` : `${money(Math.abs(p.moveAmount))} 元`;
  const coreReview = evaluation().action_code === "reduce_core_review";
  const buttons = [["buy", "买入"], ["sell", "卖出"]].map(([dir, label]) => h("button", {
    type: "button", "data-dir": dir, "aria-pressed": String((p.move > 0 ? "buy" : "sell") === dir), text: label }));
  const input = h("input", { class: "exec-amount", inputmode: "decimal", placeholder: "实际成交金额" });
  const summary = h("p", { class: "exec-amt num" });
  const readNext = () => {
    if (budget === null) return { error: "记录执行需要先填策略资金池金额" };
    const amount = Number(input.value);
    if (!Number.isFinite(amount) || amount <= 0) return { pending: true };
    const sign = buttons.find((b) => b.getAttribute("aria-pressed") === "true").dataset.dir === "buy" ? 1 : -1;
    const delta = sign * amount / budget;
    let tactical = p.tactical;
    let core = p.core;
    if (sign > 0) {
      const toTactical = Math.min(delta, Math.max(0, TACTICAL_CAP - tactical));
      tactical += toTactical;
      core += delta - toTactical;
      if (core + tactical > HEAVY_LINE) return { error: "买入后超过 80% 重仓线，请检查金额" };
    } else {
      const fromTactical = Math.min(-delta, tactical);
      tactical -= fromTactical;
      const rest = -delta - fromTactical;
      if (rest > 0) {
        if (!coreReview) return { error: "卖出金额超过战术仓；核心仓只在降档复核时减" };
        const fromCore = Math.min(rest, Math.max(0, core - CORE_FLOOR));
        core -= fromCore;
        if (rest > fromCore) return { error: "核心仓最多减到 45% 保护线" };
      }
    }
    return { next: { current: (core + tactical) * 100, tactical: tactical * 100 }, amount: sign * amount };
  };
  const update = () => {
    const result_ = readNext();
    summary.textContent = result_.pending ? "填入实际成交金额后，这里显示执行后的结构。"
      : result_.error || `执行后 总仓位 ${pct(result_.next.current / 100, 2)} · 战术仓 ${pct(result_.next.tactical / 100, 2)}`;
  };
  for (const button of buttons) {
    button.addEventListener("click", () => {
      for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
      update();
    });
  }
  input.addEventListener("input", update);
  $("#execRows").replaceChildren(h("div", { class: "exec-row", "data-asset": "h30269" },
    h("div", { class: "exec-what" }, h("b", { text: "红利低波" }),
      h("span", { text: `系统建议 ${p.move > 0 ? "买入" : "卖出"} ${suggested}` })),
    h("div", { class: "exec-controls" }, h("div", { class: "seg dir-seg", role: "group", "aria-label": "方向" }, buttons),
      h("div", { class: "field" }, input, h("i", { text: "元" })))), summary);
  update();
  return { readNext, focus: () => input.focus() };
}

function openExec() {
  const r = compute();
  if (!r.ok || r.cooldown || Math.abs(r.plan.move) < 1e-9) return;
  state.sheet = execSheet(r);
  $("#exec").hidden = false;
  $("#actionRow").hidden = true;
  state.sheet.focus();
}

function recordExecution() {
  const r = compute();
  if (!r.ok || !state.sheet) return;
  const next = state.sheet.readNext();
  if (next.pending) {
    toast("先填实际成交金额");
    return;
  }
  if (next.error) {
    toast(next.error);
    return;
  }
  const list = store.get(KEYS.exec, []);
  list.push({ t: Date.now(), budget: r.v.budget, before: r.v, after: next.next,
    items: [{ asset: "h30269", suggested_amount: r.plan.moveAmount, amount: next.amount }] });
  store.set(KEYS.exec, list.slice(-60));
  state.sheet = null;
  inputs.current.value = String(Number(next.next.current.toFixed(8)));
  inputs.tactical.value = String(Number(next.next.tactical.toFixed(8)));
  saveInputs();
  render();
  festive.celebrate("已记录执行");
}

function undoLast() {
  const list = store.get(KEYS.exec, []);
  const last = list.pop();
  if (!last) return;
  store.set(KEYS.exec, list);
  inputs.current.value = String(last.before.current);
  inputs.tactical.value = String(last.before.tactical);
  saveInputs();
  render();
  toast("已撤销上一条执行");
}

let timer;
for (const el of Object.values(inputs)) {
  el.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { saveInputs(); render(); }, 220);
  });
}
for (const button of $$("[data-range]")) {
  button.addEventListener("click", () => {
    state.range = Number(button.dataset.range);
    for (const other of $$("[data-range]")) other.setAttribute("aria-selected", String(other === button));
    render();
  });
}
$("#execBtn").addEventListener("click", openExec);
$("#execCancel").addEventListener("click", () => { $("#exec").hidden = true; render(); });
$("#exec").addEventListener("submit", (event) => { event.preventDefault(); recordExecution(); });
$("#clearLog").addEventListener("click", () => { store.set(KEYS.exec, []); render(); toast("执行记录已清空"); });
$("#refresh").addEventListener("click", () => load({ announce: true }));
$("#mbBtn").addEventListener("click", () => {
  $("#position").scrollIntoView({ behavior: "smooth", block: "start" });
  inputs.current.focus();
});
bindAmbient();
bindMobileBar();

renderFailure();
load();
reveal();
