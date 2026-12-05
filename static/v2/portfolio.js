import { calculatePortfolioPosition } from "/static/portfolio-position.js";
import { roll, viewTransition, toast, reveal } from "/static/v2/motion.js";
import { initFestive } from "/static/v2/festive.js";

const festive = initFestive();
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const h = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...kids.flat().filter((kid) => kid !== null && kid !== undefined));
  return node;
};
const money = (n) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = (v, d = 1) => `${(v * 100).toFixed(d)}%`;
const pad = (n) => String(n).padStart(2, "0");
const day = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s);
const ASSET = { hs300: "沪深300", h30269: "红利低波" };
const WINDOW_KEYS = ["full", "10y", "5y"];
const WINDOW_LABEL = { full: "全历史", "10y": "近10年", "5y": "近5年" };

// Mirrored from the repository configuration so the page never invents rules.
const LADDER = [
  { min: 70, exposure: 0 }, { min: 60, exposure: 0.125 }, { min: 50, exposure: 0.375 },
  { min: 40, exposure: 0.625 }, { min: 30, exposure: 0.875 }, { min: 0, exposure: 1 },
]; // hs300/config.json allocation.pe_ladder
const COOLDOWN_SESSIONS = 5; // portfolio/config.json rebalance.cooldown_trading_days

const KEYS = { hs: "v2.hs300", div: "v2.h30269", cash: "v2.cash", tac: "v2.divTac", exec: "v2.executions", festive: "v2.festive" };
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

const FIXTURE = new URLSearchParams(location.search).get("fixture") === "1";
const state = { portfolio: null, hs300: null, mode: "close", liveAvailable: false, picked: false, failed: false, error: "", busy: false };
const inputs = { hs: $("#inHs"), div: $("#inDiv"), cash: $("#inCash"), tac: $("#inTac") };

const readInputs = () => Object.fromEntries(Object.entries(inputs)
  .map(([key, el]) => [key, el.value.trim() === "" ? 0 : Number(el.value)]));
const writeInputs = (values) => {
  for (const [key, el] of Object.entries(inputs)) el.value = values[key] ? String(Math.round(values[key])) : "";
};
const saveInputs = () => {
  const v = readInputs();
  for (const key of Object.keys(inputs)) store.set(KEYS[key], v[key]);
};
for (const [key, el] of Object.entries(inputs)) {
  const saved = store.get(KEYS[key], 0);
  if (saved) el.value = String(saved);
}

async function getJson(path) {
  const response = await fetch(path, { cache: "no-store", headers: { Accept: "application/json" } });
  const body = await response.json();
  if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`);
  return body.data ?? body;
}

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

// Close view = the settled, confirmed decision. Live view = the same rules applied to the
// current quote, shown as advice only because the session has not closed.
function hsView(mode) {
  const settled = state.hs300;
  if (mode === "live") {
    const a = settled.analysis || {};
    const live = a.windows || {};
    const values = WINDOW_KEYS.map((key) => live[key]?.exposure).filter(Number.isFinite);
    const complete = values.length === WINDOW_KEYS.length;
    const agreed = complete && Boolean(a.consensus?.agreed) && values.every((v) => Math.abs(v - a.consensus.exposure) < 1e-9);
    const repair = settled.reentry_repair || {};
    const floor = complete ? Math.min(...values) : null;
    return {
      available: a.quality?.available === true,
      can_decide: a.quality?.can_decide === true,
      agreed,
      consensus_exposure: agreed ? a.consensus.exposure : "HOLD",
      window_min: floor,
      window_max: complete ? Math.max(...values) : null,
      windows: live,
      execution: { ...(settled.execution || {}), target: agreed ? a.consensus.exposure : null, buy_confirmed: true, sell_confirmed: true },
      reentry_repair: { ...repair, enabled: true, target_exposure: floor,
        ready: !agreed && floor !== null && floor > 0 && (repair.floor_positive_closes ?? 0) >= (repair.min_closes ?? 5) },
      pe_percentile: live.full?.pe_percentile ?? null,
      erp_percentile: live.full?.erp_percentile ?? null,
      pe: a.pe ?? settled.pe, erp: a.erp ?? settled.erp, price: a.price ?? settled.price_index?.level,
      as_of: a.date || settled.as_of, time: a.time || null,
    };
  }
  const c = settled.consensus || {};
  return {
    available: settled.quality?.analysis_available !== false,
    can_decide: settled.quality?.actionable === true,
    agreed: Boolean(c.agreed && Number.isFinite(c.exposure)),
    consensus_exposure: c.agreed ? c.exposure : "HOLD",
    window_min: c.min_exposure ?? null,
    window_max: c.max_exposure ?? null,
    windows: settled.windows || {},
    execution: settled.execution || {},
    reentry_repair: c.agreed === false ? settled.reentry_repair || null : null,
    pe_percentile: settled.windows?.full?.pe_percentile ?? settled.pe_percentile,
    erp_percentile: settled.windows?.full?.erp_percentile ?? settled.erp_percentile,
    pe: settled.pe, erp: settled.erp, price: settled.price_index?.level, as_of: settled.as_of, time: null,
  };
}

function dataFor(mode) {
  const base = structuredClone(state.portfolio);
  base.sleeves.hs300 = { ...base.sleeves.hs300, ...hsView(mode) };
  return base;
}

function sessionsSince(t) {
  const start = new Date(t);
  const end = new Date();
  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  let n = 0;
  for (const d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
    const weekday = d.getDay();
    if (weekday >= 1 && weekday <= 5) n += 1;
  }
  return n;
}

function compute(data) {
  const v = readInputs();
  const total = v.hs + v.div + v.cash;
  if (![v.hs, v.div, v.cash, v.tac].every((n) => Number.isFinite(n) && n >= 0)) {
    return { ok: false, why: "金额请填不小于 0 的数字。", v, total };
  }
  if (!(total > 0)) return { ok: false, empty: true, v, total };
  if (v.tac > v.div) return { ok: false, why: "红利战术仓不能大于红利总持仓。", v, total };
  const plan = calculatePortfolioPosition(data, v.hs / total * 100, v.div / total * 100, String(total),
    { divTacticalPctText: v.tac ? String(v.tac / total * 100) : "" });
  if (!plan.valid) return { ok: false, why: plan.reason, v, total };
  const moves = [["hs300", "hs"], ["h30269", "div"]]
    .map(([asset, key]) => ({ asset, key, name: ASSET[asset], move: plan.moves[asset], amount: plan.amounts[key === "hs" ? "moveHs" : "moveDiv"],
      before: plan.current[asset], after: plan.after[asset], beforeAmount: v[key] }))
    .filter((m) => Math.abs(m.move) > 1e-9);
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

function cooldownNote(asset, direction) {
  const list = store.get(KEYS.exec, []);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i].items.find((x) => x.asset === asset);
    if (!item) continue;
    const sessions = sessionsSince(list[i].t);
    return Math.sign(item.amount) === direction && sessions < COOLDOWN_SESSIONS ? sessions : null;
  }
  return null;
}

function buildReasons(r, data) {
  const hs = data.sleeves.hs300;
  const dv = data.sleeves.h30269;
  const rep = hs.reentry_repair || {};
  const live = state.mode === "live";
  const items = [];
  if (live) items.push({ n: "参", name: "口径", text: `盘中参考，按 ${hs.time || "当前"} 报价估算，未收盘确认；收盘后以收盘决策为准。` });
  if (!hs.available || hs.can_decide !== true) items.push({ n: 1, name: "沪深300", text: live ? "报价不可用于测算，暂不生成动作。" : "数据待核验，暂不生成动作。" });
  else if (r.ok && r.moves.some((m) => m.asset === "hs300" && m.move > 0) && !hs.agreed) {
    items.push({ n: 1, name: "沪深300", text: `三个窗口${live ? "按当前报价" : `连续 ${rep.floor_positive_closes} 个收盘日`}都支持持仓，最保守窗口给 ${pct(rep.target_exposure)}；你的仓位在 ${pct(rep.flat_threshold, 0)} 以内，所以补首档。` });
  } else if (hs.agreed) items.push({ n: 1, name: "沪深300", text: `三窗口一致，目标 ${pct(hs.consensus_exposure)}${live ? "（未收盘确认）" : ""}。` });
  else items.push({ n: 1, name: "沪深300", text: `三窗口分歧（${pct(hs.window_min)}～${pct(hs.window_max)}），维持现仓。` });
  if (dv.blocked) items.push({ n: 2, name: "红利低波", text: `数据待核验（${(dv.blockers || []).join("；")}）。` });
  else items.push({ n: 2, name: "红利低波", text: `${dv.decision}。${dv.reason || ""}` });
  if (r.ok) {
    const p = r.plan;
    items.push({ n: 3, name: "现金", text: `调整后 ${pct(p.after.cash)}，${p.after.cash >= 0.1 - 1e-9 ? "守住 10% 底线" : "低于 10% 底线，请复核"}。${p.capTrimmed ? "买入额度已按现金底线压缩。" : ""}` });
    for (const m of r.moves) {
      const sessions = cooldownNote(m.asset, Math.sign(m.move));
      if (sessions !== null) items.push({ n: "!", warn: true, name: "冷却提醒", text: `${m.name}距上次同向执行只有 ${sessions} 个交易日，建议等满 ${COOLDOWN_SESSIONS} 个再动。` });
    }
  } else items.push({ n: 3, name: "现金", text: "填入后检查是否守住 10% 底线。" });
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
  let sub = signalLine(data);
  if (!r.ok && !r.empty) {
    stateName = "error";
    what = "仓位数字有误";
    chip = "请检查";
    sub = r.why;
  } else if (r.ok && !r.moves.length) {
    const p = r.plan;
    stateName = "hold";
    what = "今天不动";
    chip = "维持现仓";
    sub = `沪深300 ${pct(p.current.hs300)} · 红利低波 ${pct(p.current.h30269)} · 现金 ${pct(p.current.cash)}`;
  } else if (r.ok) {
    const p = r.plan;
    const m = r.moves[0];
    stateName = m.move > 0 ? "buy" : "sell";
    chip = live ? "参考 · 可执行" : "可执行";
    what = `${m.name} ${m.move > 0 ? "买入" : "卖出"}`;
    amount = Math.abs(m.amount);
    const rest = r.moves.slice(1).map((x) => `${x.name} ${x.move > 0 ? "买入" : "卖出"} ${money(Math.abs(x.amount))} 元`).join("；");
    sub = `调整后 沪深300 ${pct(p.after.hs300)} · 红利低波 ${pct(p.after.h30269)} · 现金 ${pct(p.after.cash)}${rest ? `；同时 ${rest}` : ""}`;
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
    $("#nowCash").textContent = pct(r.plan.current.cash);
    $("#afterCash").textContent = pct(r.plan.after.cash);
    $("#lgHs").textContent = `${pct(r.plan.current.hs300)} → ${pct(r.plan.after.hs300)}`;
    $("#lgDv").textContent = `${pct(r.plan.current.h30269)} → ${pct(r.plan.after.h30269)}`;
  }
  $("#reasons").replaceChildren(...buildReasons(r, data).map((item) => h("li", { class: item.warn ? "warn" : null },
    h("span", { class: "ico", text: String(item.n) }),
    h("div", {}, h("b", { text: item.name }), `：${item.text}`))));
  $("#actionRow").hidden = !(r.ok && r.moves.length);
  $("#exec").hidden = true;
  $("#mbText").textContent = amount === null ? what : `${what} ${money(amount)} 元`;
}

function renderExecLog() {
  const list = store.get(KEYS.exec, []);
  const stamp = (t) => {
    const d = new Date(t);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const describe = (entry) => entry.items
    .map((x) => `${ASSET[x.asset]} ${x.amount >= 0 ? "买入" : "卖出"} ${money(Math.abs(x.amount))} 元${Math.abs(Math.abs(x.amount) - Math.abs(x.suggested_amount ?? x.amount)) >= 1 ? `（建议 ${money(Math.abs(x.suggested_amount))}）` : ""}`)
    .join("，");
  $("#execLog").replaceChildren(...(list.length
    ? list.slice(-5).reverse().map((entry) => h("li", {}, h("span", { text: stamp(entry.t) }),
      h("span", { class: "num", text: describe(entry) })))
    : [h("li", {}, h("span", { text: "还没有执行记录" }))]));
  const last = list.at(-1);
  const since = last ? sessionsSince(last.t) : 0;
  $("#lastChange").textContent = last ? `上次执行：${since === 0 ? "今天" : `${since} 个交易日前`}` : "";
  const line = $("#lastExec");
  line.hidden = !last;
  if (last) {
    line.replaceChildren(h("span", { text: `已记录 ${stamp(last.t)} ${describe(last)}` }),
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
    fact("PE", Number(hs.pe).toFixed(2), `分位 ${pct(hs.pe_percentile / 100, 1)}`),
    fact("股债利差 ERP", pct(hs.erp / 100, 2), `分位 ${pct(hs.erp_percentile / 100, 1)}`),
    fact("回补门槛", `≤ ${pct((hs.reentry_repair || {}).flat_threshold ?? 0.05, 0)}`, `补至 ${pct((hs.reentry_repair || {}).target_exposure ?? 0)}`));
  $("#hsWins").replaceChildren(...WINDOW_KEYS.map((key) => {
    const bar = h("i");
    requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.width = pct(hs.windows[key]?.exposure ?? 0); }));
    return h("div", { class: "row" }, h("span", { text: WINDOW_LABEL[key] }), h("div", { class: "track" }, bar),
      h("span", { class: "num", text: pct(hs.windows[key]?.exposure ?? 0) }));
  }));
  const labels = ["≥70%", "60–70%", "50–60%", "40–50%", "30–40%", "<30%"];
  const pe = hs.windows.full?.pe_percentile ?? 0;
  const index = Math.max(0, LADDER.findIndex((rung) => pe >= rung.min));
  $("#rungs").replaceChildren(h("span", { class: "marker", id: "marker" }),
    ...LADDER.map((rung, i) => h("div", { class: i === index ? "rung on" : "rung" }, h("b", { class: "num", text: pct(rung.exposure) }), labels[i])));
  requestAnimationFrame(() => requestAnimationFrame(() => { $("#marker").style.left = `${(index + 0.5) / LADDER.length * 100}%`; }));

  $("#dvVer").textContent = `${dv.model_version}${dv.quote_status === "盘中" ? " · 盘中" : ""}`;
  $("#dvFacts").replaceChildren(
    fact("收盘", Number(dv.close).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), day(dv.as_of)),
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
    $("#histTable").dataset.ready = "1";
  }
}

function renderStatus() {
  const live = state.mode === "live";
  const hs = state.hs300;
  $("#statusText").textContent = live
    ? `盘中 ${hs.analysis?.time || ""} · 报价 ${Number(hs.analysis?.price).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `收盘 ${day(hs.as_of)} · 数据已确认`;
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
  $("#actionRow").hidden = true;
  $("#exec").hidden = true;
  $("#reasons").replaceChildren();
  $("#mbText").textContent = state.failed ? "数据加载失败" : "加载中";
}

function render() {
  if (!state.portfolio || !state.hs300) {
    renderFailure();
    return;
  }
  const data = dataFor(state.mode);
  renderAction(compute(data), data);
  renderExecLog();
  renderEvidence(data);
  renderStatus();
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
    state.liveAvailable = state.hs300?.analysis?.quality?.can_decide === true;
    if (!state.picked) state.mode = state.liveAvailable ? "live" : "close";
    else if (state.mode === "live" && !state.liveAvailable) state.mode = "close";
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

function execSheet(r) {
  const rows = r.moves.map((m) => {
    const buttons = [["buy", "买入"], ["sell", "卖出"]].map(([dir, label]) => h("button", {
      type: "button", "data-dir": dir, "aria-pressed": String((m.move > 0 ? "buy" : "sell") === dir), text: label }));
    const input = h("input", { class: "exec-amount", inputmode: "decimal", placeholder: "实际成交金额" });
    const row = h("div", { class: "exec-row", "data-asset": m.asset },
      h("div", { class: "exec-what" }, h("b", { text: m.name }),
        h("span", { text: `${state.mode === "live" ? "盘中参考" : "系统建议"} ${m.move > 0 ? "买入" : "卖出"} ${money(Math.abs(m.amount))} 元` })),
      h("div", { class: "exec-controls" }, h("div", { class: "seg dir-seg", role: "group", "aria-label": "方向" }, buttons),
        h("div", { class: "field" }, input, h("i", { text: "元" }))));
    for (const button of buttons) {
      button.addEventListener("click", () => {
        for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
        update();
      });
    }
    input.addEventListener("input", update);
    return row;
  });
  const summary = h("p", { class: "exec-amt num" });
  $("#execRows").replaceChildren(...rows, summary);
  function readNext() {
    const next = { ...r.v };
    for (const row of rows) {
      const asset = row.dataset.asset;
      const key = asset === "hs300" ? "hs" : "div";
      const dir = row.querySelector("[aria-pressed=true]").dataset.dir;
      const amount = Number(row.querySelector(".exec-amount").value);
      if (!Number.isFinite(amount) || amount <= 0) return { pending: true };
      const sign = dir === "buy" ? 1 : -1;
      if (sign < 0 && amount > next[key]) return { error: `${ASSET[asset]}卖出金额超过当前持仓` };
      next[key] += sign * amount;
      next.cash -= sign * amount;
      if (asset === "h30269" && sign < 0) next.tac = Math.max(0, Math.min(next.div, next.tac - amount));
    }
    if (next.cash < 0) return { error: "现金不足，请检查金额" };
    return { next };
  }
  function update() {
    const state_ = readNext();
    summary.textContent = state_.pending ? "填入每笔实际成交金额后，这里显示执行后的结构。"
      : state_.error || `执行后 沪深300 ${pct(state_.next.hs / r.total)} · 红利低波 ${pct(state_.next.div / r.total)} · 现金 ${pct(state_.next.cash / r.total)}`;
  }
  update();
  return { rows, readNext };
}

function openExec() {
  const data = dataFor(state.mode);
  const r = compute(data);
  if (!r.ok || !r.moves.length) return;
  state.sheet = execSheet(r);
  $("#exec").hidden = false;
  $("#actionRow").hidden = true;
  state.sheet.rows[0].querySelector(".exec-amount").focus();
}

function recordExecution() {
  const data = dataFor(state.mode);
  const r = compute(data);
  if (!r.ok || !state.sheet) return;
  const result = state.sheet.readNext();
  if (result.pending) {
    toast("先填实际成交金额");
    return;
  }
  if (result.error) {
    toast(result.error);
    return;
  }
  const next = result.next;
  const items = r.moves.map((m) => {
    const row = state.sheet.rows.find((x) => x.dataset.asset === m.asset);
    const sign = row.querySelector("[aria-pressed=true]").dataset.dir === "buy" ? 1 : -1;
    return { asset: m.asset, mode: state.mode, suggested_amount: m.amount, amount: sign * Number(row.querySelector(".exec-amount").value) };
  });
  next.tac = Math.min(next.tac, next.div);
  const list = store.get(KEYS.exec, []);
  list.push({ t: Date.now(), total: r.total, before: r.v, after: next, items });
  store.set(KEYS.exec, list.slice(-60));
  state.sheet = null;
  writeInputs(next);
  saveInputs();
  render();
  festive.celebrate("已记录执行");
}

function undoLast() {
  const list = store.get(KEYS.exec, []);
  const last = list.pop();
  if (!last) return;
  store.set(KEYS.exec, list);
  writeInputs(last.before);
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
for (const button of $$(".mode [data-mode]")) {
  button.addEventListener("click", () => {
    if (button.disabled || button.dataset.mode === state.mode) return;
    state.mode = button.dataset.mode;
    state.picked = true;
    viewTransition(render);
  });
}
$("#execBtn").addEventListener("click", openExec);
$("#execCancel").addEventListener("click", () => { $("#exec").hidden = true; render(); });
$("#exec").addEventListener("submit", (event) => { event.preventDefault(); recordExecution(); });
$("#clearLog").addEventListener("click", () => { store.set(KEYS.exec, []); render(); toast("执行记录已清空"); });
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

renderFailure();
load();
reveal();
