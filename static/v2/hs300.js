import { calculatePosition } from "/static/hs300-position.js";
import {
  $, $$, h, money, pct, day, num, store, getJson, stamp, logRows,
  bindAmbient, bindMobileBar, roll, viewTransition, toast, reveal, initFestive,
} from "/static/v2/desk.js";
import { closeHs300Usable, liveHs300Usable, chinaDay, cooldownText, observedSessions, recentSameDirection } from "/static/v2/decision.js";
import { renderChart } from "/static/v2/chart.js";

const festive = initFestive();
const KEYS = { pos: "v2.hs300.pos", budget: "v2.hs300.budget", exec: "v2.hs300.exec" };
const LADDER = [
  { min: 70, exposure: 0 }, { min: 60, exposure: 0.125 }, { min: 50, exposure: 0.375 },
  { min: 40, exposure: 0.625 }, { min: 30, exposure: 0.875 }, { min: 0, exposure: 1 },
]; // hs300/config.json allocation.pe_ladder
const WINDOW_KEYS = ["full", "10y", "5y"];
const WINDOW_LABEL = { full: "全历史", "10y": "近10年", "5y": "近5年" };
const TONE = { positive: "偏正面", caution: "需留意", warning: "偏负面", wait: "中性", neutral: "中性" };

// 三窗口分位游标尺：把 PE 阶梯、±2.0 分位回滞缓冲、PE/ERP 分位画在同一条 0-100% 刻度上
const HYSTERESIS_PP = 2.0; // hs300/config.json allocation.hysteresis.pe_percentile_pp
const LADDER_BANDS = LADDER.map((rung, i) => ({ from: rung.min, to: LADDER[i - 1]?.min ?? 100, exposure: rung.exposure }));
const LADDER_EDGES = [30, 40, 50, 60, 70];

function renderRuler(windows, consensus) {
  const box = $("#ruler");
  if (!box) return;
  const scale = h("div", { class: "ruler-scale", "aria-hidden": "true" },
    ...LADDER_BANDS.map((band) => h("i", { class: "band", style: `left:${band.from}%;width:${band.to - band.from}%;--tone:${band.exposure}` },
      h("span", { text: pct(band.exposure, 1) }))));
  box.replaceChildren(scale, ...WINDOW_KEYS.map((key) => {
    const w = windows[key] || {};
    const pe = Number(w.pe_percentile ?? 0);
    const erp = Number(w.erp_percentile ?? 0);
    return h("div", { class: "ruler-row" },
      h("div", { class: "ruler-head" },
        h("span", { class: "ruler-name", text: WINDOW_LABEL[key] }),
        h("span", { class: "ruler-facts num" },
          h("em", { class: "pe", text: `PE ${pe.toFixed(1)}%` }),
          h("em", { class: "erp", text: `ERP ${erp.toFixed(1)}%` })),
        h("b", { class: "ruler-target num", text: pct(w.exposure ?? 0) })),
      h("div", { class: "ruler-track" },
        ...LADDER_BANDS.map((band) => h("i", { class: "band", style: `left:${band.from}%;width:${band.to - band.from}%;--tone:${band.exposure}` })),
        ...LADDER_EDGES.map((edge) => h("i", { class: "hyst", style: `left:${edge - HYSTERESIS_PP}%;width:${HYSTERESIS_PP * 2}%` })),
        ...LADDER_EDGES.map((edge) => h("i", { class: "tick", style: `left:${edge}%` })),
        h("i", { class: "cursor pe", style: `left:${pe}%`, title: `PE 分位 ${pe.toFixed(1)}%` }),
        h("i", { class: "cursor erp", style: `left:${erp}%`, title: `ERP 分位 ${erp.toFixed(1)}%` })));
  }));
  const c = consensus || {};
  const note = $("#rulerNote");
  if (note) {
    const lo = pct(c.min_exposure ?? 0);
    const hi = pct(c.max_exposure ?? 0);
    const agreed = Boolean(c.agreed);
    const target = agreed && typeof c.exposure === "number" ? `目标 ${pct(c.exposure)}` : "维持现仓（HOLD）";
    note.textContent = `三窗口目标 ${lo}–${hi}，${agreed ? "一致" : "分歧"}，${target}。目标仓位 = min(PE 阶梯, ERP 闸门 30/70) 后向下取整到 12.5% 网格；边界两侧各 2.0 个分位点是回滞缓冲，避免阈值附近来回调仓。`;
  }
}

const state = { data: null, flows: null, expectation: null, view: "close", liveAvailable: false, picked: false, failed: false, error: "", busy: false, range: 132, chartSig: "" };
const inputs = { pos: $("#inPos"), budget: $("#inBudget") };
for (const [key, el] of Object.entries(inputs)) {
  const saved = store.get(KEYS[key], null);
  if (saved !== null) el.value = String(saved);
}
const readInputs = () => ({
  pos: inputs.pos.value.trim() === "" ? null : Number(inputs.pos.value),
  budget: inputs.budget.value.trim() === "" ? null : Number(inputs.budget.value),
});
const saveInputs = () => {
  const v = readInputs();
  for (const key of Object.keys(inputs)) store.set(KEYS[key], v[key]);
};

function compute() {
  const v = readInputs();
  if (v.pos === null) return { ok: false, empty: true, v };
  if (!Number.isFinite(v.pos) || v.pos < 0 || v.pos > 100) return { ok: false, why: "仓位请填 0–100 之间的数字。", v };
  if (v.budget !== null && (!Number.isFinite(v.budget) || v.budget <= 0)) return { ok: false, why: "资金池金额需大于 0，或留空只看比例。", v };
  const result = calculatePosition(state.data, String(v.pos), v.budget === null ? "" : String(v.budget),
    { mode: state.view === "live" ? "intraday" : "settled_review" });
  if (!result.valid) return { ok: false, why: result.reason, v };
  const cooldown = recentSameDirection(store.get(KEYS.exec, []), "hs300", Math.sign(result.overall.move), observedSessions(state.data));
  return { ok: true, result, v, cooldown };
}

function currentWindows() {
  const live = state.view === "live";
  return (live ? state.data.analysis?.windows : state.data.windows) || {};
}

function signalLine() {
  const rep = state.data.reentry_repair || {};
  const live = state.view === "live";
  const text = rep.ready
    ? `仓位不超过 ${pct(rep.flat_threshold, 0)} 时可补首档至 ${pct(rep.target_exposure)}`
    : state.data.consensus?.agreed ? `三窗口目标 ${pct(state.data.consensus.exposure)}` : "三窗口分歧，维持现仓";
  return `${live ? `按 ${state.data.analysis?.time || "当前"} 报价` : `按 ${day(state.data.as_of)} 收盘`}：${text}。`;
}

function describe(r) {
  if (!r.ok) {
    return { state: r.empty ? "empty" : "error", what: r.empty ? "填入仓位，给出今日动作" : "仓位数字有误",
      chip: r.empty ? "待填仓位" : "请检查", amount: null, sub: r.empty ? signalLine() : r.why };
  }
  const p = r.result;
  if (r.cooldown) return { state: "wait", what: "同向冷却中", chip: "等待收盘", amount: null, sub: cooldownText(r.cooldown) };
  const move = p.overall.move ?? 0;
  if (Math.abs(move) < 1e-9) {
    return { state: "hold", what: "今天不动", chip: "维持现仓", amount: null, sub: `现仓 ${pct(p.current)} · 现金 ${pct(1 - p.current)}` };
  }
  const dir = move > 0 ? "买入" : "卖出";
  const amount = r.v.budget === null
    ? { value: Math.abs(move) * 100, unit: "个百分点", text: (Math.abs(move) * 100).toFixed(1) }
    : { value: Math.abs(p.overall.moveAmount), unit: "元", text: money(Math.abs(p.overall.moveAmount)) };
  const ready = state.view === "close" && p.canAct && closeHs300Usable(state.data);
  return {
    state: ready ? (move > 0 ? "buy" : "sell") : "wait",
    what: `${ready ? "" : "测算 "}沪深300 ${dir}`,
    chip: ready ? "收盘计划" : state.view === "live" ? "盘中测算" : "待确认",
    amount,
    sub: `调整后 ${pct(p.overall.after)} · 现金 ${pct(1 - p.overall.after)}${ready ? "" : `；${p.reasons.join("；")}`}`,
  };
}

function buildReasons(r) {
  const d = state.data;
  const rep = d.reentry_repair || {};
  const live = state.view === "live";
  const windows = currentWindows();
  const values = WINDOW_KEYS.map((key) => windows[key]?.exposure).filter(Number.isFinite);
  const items = [];
  if (live) items.push({ n: "参", name: "口径", text: `盘中参考，按 ${d.analysis?.time || "当前"} 报价估算，未收盘确认；收盘后以收盘决策为准。` });
  if (r.ok && r.result.reentry) {
    items.push({ n: 1, name: "回补", text: `三个窗口${live ? "按当前报价" : `连续 ${rep.floor_positive_closes} 个收盘日`}都支持持仓，最保守窗口给 ${pct(rep.target_exposure)}；你的仓位在 ${pct(rep.flat_threshold, 0)} 以内，所以补首档。` });
  } else if (r.ok && r.result.agreed) {
    items.push({ n: 1, name: "三窗口", text: `三窗口目标 ${pct(r.result.overall.target)}。${r.result.canAct && !r.cooldown && !live ? "本次计划走一档。" : ""}` });
  } else {
    items.push({ n: 1, name: "三窗口", text: values.length === 3 ? `分歧（${pct(Math.min(...values))}～${pct(Math.max(...values))}），维持现仓。` : "数据不足，暂不生成动作。" });
  }
  const pe = windows.full?.pe_percentile ?? d.pe_percentile;
  const erp = windows.full?.erp_percentile ?? d.erp_percentile;
  const rung = LADDER.find((x) => pe >= x.min) || LADDER.at(-1);
  items.push({ n: 2, name: "估值", text: `PE ${num(d.pe)}（分位 ${pct(pe / 100, 1)}），对应阶梯上限 ${pct(rung.exposure)}；盈利收益率与国债利差 ${pct(d.erp / 100, 2)}（分位 ${pct(erp / 100, 1)}）。` });
  if (r.ok) {
    items.push({ n: 3, name: "现金", text: `调整后现金 ${pct(1 - r.result.overall.after)}。` });
    if (r.cooldown) items.push({ n: "!", warn: true, name: "同向冷却", text: cooldownText(r.cooldown) });
  } else items.push({ n: 3, name: "现金", text: "填入后显示调整后的现金比例。" });
  return items;
}

function renderAction(r) {
  const d = describe(r);
  const el = $("#action");
  el.dataset.state = d.state;
  el.dataset.view = state.view;
  $("#chip").textContent = d.chip;
  $("#eyebrow").textContent = state.view === "live"
    ? `盘中参考 · 报价 ${day(state.data.analysis?.date)} ${state.data.analysis?.time || ""}`
    : `收盘决策 · ${day(state.data.as_of)} 收盘`;
  $("#what").textContent = d.what;
  $("#amount").hidden = $("#unit").hidden = d.amount === null;
  if (d.amount) {
    $("#unit").textContent = d.amount.unit;
    roll($("#amount"), d.amount.value, { format: d.amount.unit === "元" ? money : (n) => n.toFixed(1) });
  }
  $("#sub").textContent = d.sub;
  $("#bars").hidden = !r.ok;
  if (r.ok && !r.cooldown) {
    const p = r.result;
    for (const [bar, weight] of [[$("#barNow"), p.current], [$("#barAfter"), p.overall.after]]) {
      bar.querySelector(".hs").style.width = pct(weight);
      bar.querySelector(".cash").style.width = pct(1 - weight);
    }
    $("#nowCash").textContent = pct(1 - p.current);
    $("#afterCash").textContent = pct(1 - p.overall.after);
    $("#lgHs").textContent = `${pct(p.current)} → ${pct(p.overall.after)}`;
  }
  $("#reasons").replaceChildren(...buildReasons(r).map((item) => h("li", { class: item.warn ? "warn" : null },
    h("span", { class: "ico", text: String(item.n) }), h("div", {}, h("b", { text: item.name }), `：${item.text}`))));
  $("#actionRow").hidden = !(r.ok && !r.cooldown && Math.abs(r.result.overall.move ?? 0) > 1e-9);
  $("#exec").hidden = true;
  $("#mbText").textContent = d.amount ? `${d.what} ${d.amount.text} ${d.amount.unit}` : d.what;
}

function describeLog(entry) {
  const item = entry.items[0];
  const differs = Number.isFinite(item.suggested_amount) && Math.abs(Math.abs(item.amount) - Math.abs(item.suggested_amount)) >= 1;
  return `沪深300 ${item.amount >= 0 ? "买入" : "卖出"} ${money(Math.abs(item.amount))} 元${differs ? `（建议 ${money(Math.abs(item.suggested_amount))}）` : ""}`;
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

function renderEvidence() {
  const d = state.data;
  const live = state.view === "live";
  const a = d.analysis || {};
  const windows = currentWindows();
  const price = live && a.price ? a.price : d.price_index?.level;
  const levels = (live ? a.conditional_levels : d.conditional_levels) || {};
  const sig = `${d.server_time || d.as_of}|${state.view}|${state.range}`;
  if (sig !== state.chartSig) {
    state.chartSig = sig;
    const pc = d.price_chart || {};
    renderChart($("#chart"), {
      bars: pc.bars || [],
      ma: { ma20: pc.ma20, ma60: pc.ma60, ma250: pc.ma250 },
      levels: [{ price: levels.buy?.level, title: "加仓观察", color: "#c8323a" }, { price: levels.sell?.level, title: "减仓观察", color: "#0b7a5c" }],
      range: state.range,
    });
  }
  $("#chartVer").textContent = `${d.model_version} · 000300 真实日 K`;
  $("#chartNote").textContent = `${day(d.price_asof)} 收盘 ${num(d.price_index?.level)} · 当前 ${num(price)} · 红涨绿跌 · 观察线只在 ±15% 内画在图上`;
  const pc = d.price_chart || {};
  $("#maRow").replaceChildren(...[["ma20", "MA20"], ["ma60", "MA60"], ["ma250", "MA250"]].map(([key, label]) => {
    const value = pc[key]?.at(-1);
    const diff = value > 0 && price > 0 ? (price / value - 1) * 100 : null;
    return h("div", { class: "ma-item" }, h("span", { text: label }), h("strong", { class: "num", text: num(value) }),
      h("em", { class: diff === null ? null : diff >= 0 ? "above" : "below", text: diff === null ? "--" : `${diff >= 0 ? "高于" : "低于"} ${Math.abs(diff).toFixed(1)}%` }));
  }));

  $("#winVer").textContent = live ? "盘中" : "收盘";
  renderRuler(windows, live ? state.data.analysis?.consensus : d.consensus);

  const distance = (level) => (level > 0 && price > 0 ? `${((level / price - 1) * 100 >= 0 ? "+" : "")}${((level / price - 1) * 100).toFixed(1)}%` : "--");
  $("#levels").replaceChildren(...[["buy", "加仓观察", levels.buy], ["sell", "减仓观察", levels.sell]].map(([key, label, level]) => h("div", { class: `level ${key}` },
    h("span", { class: "tag", text: label }), h("b", { class: "num", text: level?.level ? num(level.level, 0) : "暂无" }),
    h("span", { class: "num", text: level?.level ? `距当前 ${distance(level.level)} · 目标 ${pct(level.target ?? 0)}` : "当前条件下没有这一档" }))));
  const head = (cells) => h("thead", {}, h("tr", {}, ...cells.map((c) => h("th", { text: c }))));
  const row = (cells) => h("tr", {}, ...cells.map((c, i) => h("td", { class: i ? "num" : null, text: c })));
  const hasLive = Boolean(a.date);
  $("#compare").replaceChildren(head(["指标", "盘中测算", "正式收盘"]),
    h("tbody", {},
      row(["点位", hasLive ? num(a.price) : "--", num(d.price_index?.level)]),
      row(["PE", hasLive ? num(a.pe) : "--", num(d.pe)]),
      row(["PE 分位", hasLive ? pct((a.pe_percentile ?? 0) / 100, 1) : "--", pct((d.pe_percentile ?? 0) / 100, 1)]),
      row(["盈利收益率 − 国债", hasLive ? pct((a.erp ?? 0) / 100, 2) : "--", pct((d.erp ?? 0) / 100, 2)]),
      row(["ERP 分位", hasLive ? pct((a.erp_percentile ?? 0) / 100, 1) : "--", pct((d.erp_percentile ?? 0) / 100, 1)])));
  $("#levels").append(h("p", { class: "note", text: levels.assumption || "观察线按当前盈利与利率估算，实际数据更新后重算。" }));

  const bt = d.backtest || {};
  $("#histRange").textContent = bt.start && bt.end ? `${day(bt.start)} → ${day(bt.end)}` : "";
  const tile = (label, value) => h("div", { class: "tile" }, h("span", { text: label }), h("strong", { class: "num", text: value }));
  $("#histTiles").replaceChildren(
    tile("年化收益", pct((bt.cagr_calendar_pct ?? 0) / 100, 2)),
    tile("最大回撤", pct((bt.max_drawdown_pct ?? 0) / 100, 2)),
    tile("超额夏普", num(bt.sharpe)),
    tile("调仓次数", String(bt.trades ?? "--")),
    tile("平均仓位", pct(bt.avg_exposure ?? 0)),
    tile("锁死天数", `${bt.locked_days ?? "--"} 天`));
  $("#histNote").textContent = "收盘出信号、次日收盘成交，含 ETF 年费 0.20%、现金年化 1.80%、单边 5bp。结果来自样本内历史模拟。";
  const rep = d.reentry_repair || {};
  const fact = (label, value) => h("div", {}, h("dt", { text: label }), h("dd", { class: "num", text: value }));
  $("#repairFacts").replaceChildren(
    fact("回补开关", rep.enabled ? "已开启" : "已关闭"),
    fact("连续支持持仓", `${rep.floor_positive_closes ?? "--"} 个收盘日`),
    fact("回补门槛", `≤ ${pct(rep.flat_threshold ?? 0.05, 0)}`),
    fact("首档目标", pct(rep.target_exposure ?? 0)),
    fact("模型路径仓位", pct(rep.model_path_exposure ?? 0)),
    fact("当前是否就绪", rep.ready ? "是" : "否"));
  $("#repairNote").textContent = rep.note || "";
}

function renderExpectation() {
  const e = state.expectation;
  const box = $("#expect");
  if (!box) return;
  const y = e?.kind === "hs300-one-year-expectation" ? e.one_year_from_empty : null;
  const full = e?.kind === "hs300-one-year-expectation" ? e.full_sample : null;
  if (!y || !full || !e.sample) { box.hidden = true; return; }
  box.hidden = false;
  $("#expectRange").textContent = `${day(e.sample.start)} → ${day(e.sample.end)} · ${e.config_version}`;
  const tile = (label, value) => h("div", { class: "tile" }, h("span", { text: label }), h("strong", { class: "num", text: value }));
  $("#expectTiles").replaceChildren(
    tile("一年中位数", pct(y.median, 1)),
    tile("25% 分位", pct(y.p25, 1)),
    tile("75% 分位", pct(y.p75, 1)),
    tile("最差一年", pct(y.min, 1)),
    tile("最好一年", pct(y.max, 1)),
    tile("一年后亏损", pct(y.share_negative, 1)),
    tile("低于现金利息", pct(y.share_below_cash, 1)),
    tile(`达到全样本年化 ${pct(full.cagr, 2)}`, pct(y.share_at_or_above_full_cagr, 1)),
    tile("全年零成交", pct(y.share_no_trade, 1)),
    tile("平均仓位中位数", pct(y.median_avg_exposure, 1)));
  const head = (cells) => h("thead", {}, h("tr", {}, ...cells.map((c) => h("th", { text: c }))));
  const row = (cells) => h("tr", {}, ...cells.map((c, i) => h("td", { class: i ? "num" : null, text: c })));
  $("#expectYearly").replaceChildren(head(["年份", "策略账户", "沪深300全收益", "平均仓位", "调仓"]),
    h("tbody", {}, ...e.yearly.map((r) => row([r.partial ? `${r.year}（不完整）` : r.year,
      pct(r.strategy, 1), pct(r.index, 1), pct(r.avg_exposure, 1), `${r.trades} 次`]))));
  const a = e.account;
  const latest = e.latest_window;
  $("#expectNote").textContent =
    `口径：账户从${a.start_state}起步，每次一档 ${pct(a.step_size, 1)}，买入 ${a.buy_confirm_closes} 个收盘确认、卖出 ${a.sell_confirm_closes} 个收盘确认，仓位差 ${pct(a.deadband, 0)} 以内不动；${a.timing}；单边 ${(a.fee_one_way * 10000).toFixed(0)}bp、ETF 年费 ${pct(a.etf_fee_annual, 2)}、现金年化 ${pct(a.cash_yield_annual, 2)}。` +
    `一年预期取 ${y.windows} 个历史起点，每个起点都从空仓按同一套规则做满 ${y.window_trading_days} 个交易日。` +
    `全样本 ${day(full.start)} → ${day(full.end)}（${full.years.toFixed(1)} 年）年化 ${pct(full.cagr, 2)}、平均仓位 ${pct(full.avg_exposure, 1)}；同期指数全收益年化 ${pct(full.index_cagr, 2)}、最大回撤 ${pct(full.index_max_drawdown, 1)}。` +
    (latest ? `最近一个完整年度 ${day(latest.start)} → ${day(latest.end)}：策略 ${pct(latest.strategy, 1)}，平均仓位 ${pct(latest.avg_exposure, 1)}，调仓 ${latest.trades} 次，同期指数 ${pct(latest.index, 1)}。` : "") +
    `这是样本内历史模拟，不是未来一年的预测；模型按资金池固定、时间加权计算，如果你边攒钱边投，个人收益率会不同。`;
}

function renderFlows() {
  const f = state.flows;
  if (!f) return;
  const fact = (label, value, small) => h("div", {}, h("dt", { text: label }), h("dd", { class: "num" }, value, small ? h("small", { text: small }) : null));
  $("#flowsAsOf").textContent = f.as_of ? `${day(f.as_of)} · ${f.status === "fresh" ? "已更新" : "参考快照"}` : "暂不可用";
  $("#flowFacts").replaceChildren(
    fact("四只 ETF / 沪深300 流通市值", `${num(f.ratio_pct, 3)}%`, Number.isFinite(f.total_market_value) ? `合计 ${num(f.total_market_value / 1e8, 0)} 亿元` : ""),
    fact("近 5 日占比变化", Number.isFinite(f.ratio_change_5d_pp) ? `${f.ratio_change_5d_pp >= 0 ? "+" : ""}${num(f.ratio_change_5d_pp, 3)} 个百分点` : "样本积累中",
      Number.isFinite(f.shares_change_5d_pct) ? `份额 ${num(f.shares_change_5d_pct, 2)}% · 指数 ${num(f.index_change_5d_pct, 2)}%` : "需至少 6 个交易快照"),
    fact("近 20 日占比变化", Number.isFinite(f.ratio_change_20d_pp) ? `${f.ratio_change_20d_pp >= 0 ? "+" : ""}${num(f.ratio_change_20d_pp, 3)} 个百分点` : "样本积累中",
      Number.isFinite(f.shares_change_20d_pct) ? `份额 ${num(f.shares_change_20d_pct, 2)}% · 指数 ${num(f.index_change_20d_pct, 2)}%` : "需至少 21 个交易快照"),
    fact(`解读 · ${f.interpretation?.label || "观察"}`, TONE[f.interpretation?.tone] || "中性", ""));
  const reading = f.interpretation || {};
  $("#flowReading").replaceChildren(h("b", { text: reading.title || "暂不下结论" }), h("span", { text: `${reading.action || "继续观察。"} 只辅助估值，不独立产生交易信号。` }));
  const rows = f.history || [];
  $("#flowSpark").innerHTML = rows.length > 1
    ? `<svg viewBox="0 0 800 90" preserveAspectRatio="none"><polyline points="${rows.map((r, i) => `${i / (rows.length - 1) * 800},${80 - (r.ratio_pct / Math.max(...rows.map((x) => x.ratio_pct))) * 65}`).join(" ")}"/></svg>`
    : "";
  $("#flowNote").textContent = f.warning || (rows.length < 6 ? "历史从启用开始积累；5 日 / 20 日变化在样本足够后出现。" : "规模与份额分开观察，不把规模上升直接解释为托底买入。");
}

function renderStatus() {
  const live = state.view === "live";
  const a = state.data.analysis || {};
  $("#statusText").textContent = live ? `盘中 ${a.time || ""} · 报价 ${num(a.price)}` : `收盘 ${day(state.data.as_of)} · ${closeHs300Usable(state.data) ? "已确认" : "待核验"}`;
  const liveButton = $(".view [data-view=live]");
  liveButton.disabled = !state.liveAvailable;
  liveButton.title = state.liveAvailable ? "" : "非交易时段或报价不可用";
  for (const button of $$(".view [data-view]")) button.setAttribute("aria-selected", String(button.dataset.view === state.view));
}

function renderFailure() {
  const el = $("#action");
  el.dataset.state = "error";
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
  if (state.failed || !state.data) {
    renderFailure();
    return;
  }
  state.liveAvailable = liveHs300Usable(state.data);
  if (state.view === "live" && !state.liveAvailable) state.view = "close";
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
    state.data = await getJson("/api/hs300/dashboard");
    state.failed = false;
    state.error = "";
    state.liveAvailable = liveHs300Usable(state.data);
    if (!state.picked) state.view = state.liveAvailable ? "live" : "close";
    else if (state.view === "live" && !state.liveAvailable) state.view = "close";
    if (announce) toast(`已刷新 · ${state.view === "live" ? `报价 ${state.data.analysis.time}` : `收盘 ${day(state.data.as_of)}`}`);
  } catch (error) {
    state.failed = true;
    state.error = error?.message || String(error);
  } finally {
    state.busy = false;
    $("#refresh").disabled = false;
    render();
  }
  try {
    state.flows = await getJson("/api/hs300/etf-flows");
  } catch {
    state.flows = { status: "unavailable", warning: "资金观察暂时连接失败，不影响上方估值与仓位分析。" };
  }
  renderFlows();
  try {
    state.expectation = await getJson("/static/v2/hs300-year-expectation.json");
  } catch {
    state.expectation = null;
  }
  renderExpectation();
}

function execSheet(r) {
  const p = r.result;
  const budget = r.v.budget;
  const suggested = budget === null ? `${Math.abs(p.overall.move * 100).toFixed(1)} 个百分点` : `${money(Math.abs(p.overall.moveAmount))} 元`;
  const buttons = [["buy", "买入"], ["sell", "卖出"]].map(([dir, label]) => h("button", {
    type: "button", "data-dir": dir, "aria-pressed": String((p.overall.move > 0 ? "buy" : "sell") === dir), text: label }));
  const input = h("input", { class: "exec-amount", inputmode: "decimal", placeholder: "实际成交金额" });
  const summary = h("p", { class: "exec-amt num" });
  const readNext = () => {
    if (budget === null) return { error: "记录执行需要先填策略资金池金额" };
    const amount = Number(input.value);
    if (!Number.isFinite(amount) || amount <= 0) return { pending: true };
    const sign = buttons.find((b) => b.getAttribute("aria-pressed") === "true").dataset.dir === "buy" ? 1 : -1;
    const pos = r.v.pos + sign * amount / budget * 100;
    if (pos < 0) return { error: "卖出金额超过当前持仓" };
    if (pos > 100) return { error: "买入后仓位超过 100%" };
    return { next: { pos, budget }, amount: sign * amount };
  };
  const update = () => {
    const result = readNext();
    summary.textContent = result.pending ? "填入实际成交金额后，这里显示执行后的仓位。"
      : result.error || `执行后仓位 ${pct(result.next.pos / 100, 2)} · 现金 ${pct(1 - result.next.pos / 100, 2)}`;
  };
  for (const button of buttons) {
    button.addEventListener("click", () => {
      for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
      update();
    });
  }
  input.addEventListener("input", update);
  $("#execRows").replaceChildren(h("div", { class: "exec-row", "data-asset": "hs300" },
    h("div", { class: "exec-what" }, h("b", { text: "沪深300" }),
      h("span", { text: `${state.view === "live" ? "盘中参考" : "系统建议"} ${p.overall.move > 0 ? "买入" : "卖出"} ${suggested}` })),
    h("div", { class: "exec-controls" }, h("div", { class: "seg dir-seg", role: "group", "aria-label": "方向" }, buttons),
      h("div", { class: "field" }, input, h("i", { text: "元" })))), summary);
  update();
  return { readNext, focus: () => input.focus() };
}

function openExec() {
  const r = compute();
  if (!r.ok || r.cooldown || Math.abs(r.result.overall.move ?? 0) < 1e-9) return;
  state.sheet = execSheet(r);
  $("#exec").hidden = false;
  $("#actionRow").hidden = true;
  state.sheet.focus();
}

function recordExecution() {
  const r = compute();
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
  const list = store.get(KEYS.exec, []);
  list.push({ t: Date.now(), budget: r.v.budget, before: { pos: r.v.pos, budget: r.v.budget }, after: { pos: result.next.pos },
    items: [{ asset: "hs300", mode: state.view, suggested_amount: r.result.overall.moveAmount, amount: result.amount }] });
  store.set(KEYS.exec, list.slice(-60));
  state.sheet = null;
  inputs.pos.value = String(Number(result.next.pos.toFixed(8)));
  saveInputs();
  render();
  festive.celebrate("已记录执行");
}

function undoLast() {
  const list = store.get(KEYS.exec, []);
  const last = list.pop();
  if (!last) return;
  store.set(KEYS.exec, list);
  inputs.pos.value = String(last.before.pos);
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
for (const button of $$(".view [data-view]")) {
  button.addEventListener("click", () => {
    if (button.disabled || button.dataset.view === state.view) return;
    state.view = button.dataset.view;
    state.picked = true;
    viewTransition(render);
  });
}
for (const button of $$("[data-range]")) {
  button.addEventListener("click", () => {
    state.range = Number(button.dataset.range);
    for (const other of $$("[data-range]")) other.setAttribute("aria-selected", String(other === button));
    render();
  });
}
for (const tab of $$("[role=tab][data-tab]")) {
  tab.addEventListener("click", () => {
    const target = tab.dataset.tab;
    viewTransition(() => {
      for (const other of $$("[role=tab][data-tab]")) other.setAttribute("aria-selected", String(other === tab));
      $("#tab-history").hidden = target !== "history";
      $("#tab-repair").hidden = target !== "repair";
    });
  });
}
$("#execBtn").addEventListener("click", openExec);
$("#execCancel").addEventListener("click", () => { $("#exec").hidden = true; render(); });
$("#exec").addEventListener("submit", (event) => { event.preventDefault(); recordExecution(); });
$("#clearLog").addEventListener("click", () => { store.set(KEYS.exec, []); render(); toast("执行记录已清空"); });
$("#refresh").addEventListener("click", () => load({ announce: true }));
$("#mbBtn").addEventListener("click", () => {
  $("#position").scrollIntoView({ behavior: "smooth", block: "start" });
  inputs.pos.focus();
});
bindAmbient();
bindMobileBar();

renderFailure();
load();
reveal();
