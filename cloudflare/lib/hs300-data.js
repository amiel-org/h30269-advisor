// HS300 data fetching for Cloudflare Workers.
//
// Live sources (all public, no key):
//   * csindex.com.cn  index-perf        -> 000300 price (OHLC + rolling PE)
//   * csindex.com.cn  index-perf        -> H00300 total return
//   * eastmoney       RPTA_WEB_TREASURYYIELD -> 10Y China government yield
//
// The bond series is forward-filled from PAST observations only.
import {DEFAULT_CONFIG, buildSignalDetail, metrics, percentileOfHistory, runBacktest, windowExposures, windowNames, repairConfig, repairTarget} from "./hs300-model.js";
import { conditionalLevels, confirmationState, dashboardQuality, valuationTable } from "./hs300-decision.js";
import { buildPriceChart, liveAnalysis, quoteQuality } from "./hs300-live.js";

const CSI_PERF = "https://www.csindex.com.cn/csindex-home/perf/index-perf";
const EM_DATA = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36";

async function fetchJson(url, { referer, timeoutMs = 10000, retries = 1, signal } = {}) {
  const headers = { "User-Agent": UA };
  if (referer) headers.Referer = referer;
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const resp = await fetch(url, { headers, signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      return await resp.json();
    } catch (error) {
      lastError = controller.signal.aborted || error?.name === "AbortError" || /aborted|timeout/i.test(error?.message || "")
        ? new Error(signal?.aborted ? "刷新已结束，请稍后重试" : "数据源响应超时，请稍后重试") : error;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 400 * attempt));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  throw lastError;
}

function num(v) {
  if (v === null || v === undefined || v === "" || v === "-") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function fetchCsiSeries(code, startDate, endDate, timeoutMs = 18000, signal) {
  const url = new URL(CSI_PERF);
  url.searchParams.set("indexCode", code);
  url.searchParams.set("startDate", startDate);
  url.searchParams.set("endDate", endDate);
  const payload = await fetchJson(url.toString(), {
    referer: `https://www.csindex.com.cn/zh-CN/indices/index-detail/${code}`,
    timeoutMs,
    retries: 1, signal,
  });
  if (String(payload.code) !== "200") throw new Error(`csindex ${code}: ${payload.msg}`);
  const rows = [];
  for (const item of payload.data || []) {
    const close = num(item.close);
    if (close === null) continue;
    rows.push({
      date: String(item.tradeDate), close,
      pe: num(item.peg),
      open: num(item.open), high: num(item.high), low: num(item.low), volume: num(item.tradingVol),
    });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

function bondPageUrl(page) {
  const url = new URL(EM_DATA);
  const params = {
    reportName: "RPTA_WEB_TREASURYYIELD", columns: "ALL",
    pageSize: "500", pageNumber: String(page),
    sortColumns: "SOLAR_DATE", sortTypes: "-1",
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

// Latest price-index quote drives the explicitly estimated analysis layer.
// It never overwrites official daily observations or the settled backtest.
export async function fetchIntraday(code, signal) {
  const url = new URL("https://www.csindex.com.cn/csindex-home/perf/index-perf-oneday");
  url.searchParams.set("indexCode", code);
  try {
    const payload = await fetchJson(url.toString(), {
      referer: `https://www.csindex.com.cn/zh-CN/indices/index-detail/${code}`,
      retries: 1, timeoutMs: 5000, signal,
    });
    const h = (payload.data || {}).intraDayHeader || {};
    const raw = String(h.tradeDate || "");
    const date = raw.length === 10 ? raw.replace(/-/g, "") : (raw.length === 8 ? raw : "");
    const level = num(h.current);
    if (!date || level === null || level <= 0) return null;
    const points = (payload.data?.intraDayPerfList || []).map((r) => ({
      time: String(r.tradeTime), value: num(r.current), high: num(r.high), low: num(r.low),
    })).filter((r) => r.value > 0 && /^\d{2}:\d{2}:\d{2}$/.test(r.time));
    const highs = points.map((r) => r.high).filter((v) => v > 0);
    const lows = points.map((r) => r.low).filter((v) => v > 0);
    return {
      date,
      time: String(h.tradeTime || ""),
      level,
      change_pct: num(h.changePct),
      open: num(h.openToday),
      previous_close: num(h.closePre),
      high: highs.length ? Math.max(...highs, level) : null,
      low: lows.length ? Math.min(...lows, level) : null,
      volume: num(h.tradingVol), source: "中证指数", points,
    };
  } catch {
    return null;
  }
}

export async function fetchTencentQuote(signal) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch("https://qt.gtimg.cn/q=sh000300", { headers: { "User-Agent": UA }, signal: controller.signal });
    if (!response.ok) return null;
    const match = (await response.text()).match(/v_sh000300="([^"]+)"/);
    if (!match) return null;
    const a = match[1].split("~"), stamp = a[30];
    if (!/^\d{14}$/.test(stamp || "") || !(num(a[3]) > 0)) return null;
    return { date: stamp.slice(0, 8), time: `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`,
      level: num(a[3]), previous_close: num(a[4]), open: num(a[5]), high: num(a[33]), low: num(a[34]),
      change_pct: num(a[32]), volume: null, source: "腾讯行情（备用）", points: [] };
  } catch { return null; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

async function latestQuote(signal, now) {
  const primary = await fetchIntraday("000300", signal);
  const quality = quoteQuality(primary, now);
  if (quality.available && !["previous_session", "delayed"].includes(quality.status)) return primary;
  const backup = await fetchTencentQuote(signal);
  if (!backup) return primary;
  const stamp = (q) => q ? `${q.date} ${q.time || ""}` : "";
  return stamp(backup) > stamp(primary) ? backup : primary;
}

export async function fetchBond10y(signal) {
  const first = await fetchJson(bondPageUrl(1), { signal });
  const pages = Number(first.result?.pages);
  if (!first.success || !Number.isInteger(pages) || pages < 1 || pages > 100) throw new Error("国债分页元数据异常");
  const required = Math.min(pages, 20);
  const rest = await Promise.all(Array.from({ length: required - 1 }, (_, i) =>
    fetchJson(bondPageUrl(i + 2), { signal })));
  const out = {};
  for (const payload of [first, ...rest]) {
    if (!payload.success || !Array.isArray(payload.result?.data) || !payload.result.data.length) {
      throw new Error("国债历史分页缺失，拒绝使用残缺历史");
    }
    for (const row of payload.result.data) {
      const value = num(row.EMM00166466);
      const date = String(row.SOLAR_DATE).slice(0, 10).replaceAll("-", "");
      if (value !== null && value > 0 && /^\d{8}$/.test(date)) out[date] = value;
    }
  }
  if (Object.keys(out).sort()[0] > "20110601") throw new Error("国债历史未覆盖PE历史起点");
  return out;
}

async function fetchRecentBond(signal) {
  const payload = await fetchJson(bondPageUrl(1), { signal, timeoutMs: 7000 });
  if (!payload.success || !Array.isArray(payload.result?.data) || !payload.result.data.length) {
    throw new Error("最新国债数据暂不可用");
  }
  const out = {};
  for (const row of payload.result.data) {
    const value = num(row.EMM00166466);
    const date = String(row.SOLAR_DATE).slice(0, 10).replaceAll("-", "");
    if (validDate(date) && value > 0) out[date] = value;
  }
  return out;
}

const dayStamp = (s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`);
function validDate(d) { return /^\d{8}$/.test(d) && Number.isFinite(dayStamp(d)) && compact(new Date(dayStamp(d))) === d; }

export function alignSeries(priceRows, trRows, bond) {
  const trMap = new Map(trRows.map((r) => [r.date, r.close]));
  const bondKeys = Object.keys(bond).filter(validDate).sort();
  const dates = [], tr = [], pe = [], spread = [];
  const prices = new Map();
  for (const row of priceRows) {
    if (!validDate(row.date)) throw new Error("指数日期格式异常");
    if (prices.has(row.date) && JSON.stringify(prices.get(row.date)) !== JSON.stringify(row)) throw new Error("指数存在冲突重复行");
    prices.set(row.date, row);
  }
  for (const row of [...prices.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const d = row.date;
    const dow = new Date(dayStamp(d)).getUTCDay();
    if (dow === 0 || dow === 6 || row.pe === null || row.pe === undefined || !trMap.has(d)) continue;
    if (![row.pe, row.close, trMap.get(d)].every((v) => Number.isFinite(v) && v > 0)) throw new Error("指数或PE数值异常");
    let lo = 0, hi = bondKeys.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (bondKeys[mid] <= d) lo = mid + 1; else hi = mid; }
    const key = bondKeys[lo - 1];
    if (!key) continue;
    if ((dayStamp(d) - dayStamp(key)) / 86400000 > 7) throw new Error(`国债历史在 ${d} 缺失超过7天`);
    if (!Number.isFinite(bond[key]) || bond[key] <= 0) throw new Error("国债数值异常");
    dates.push(d); tr.push(trMap.get(d)); pe.push(row.pe); spread.push(100 / row.pe - bond[key]);
  }
  return { dates, tr, pe, spread };
}

export function compact(d) { return d.toISOString().slice(0, 10).replaceAll("-", ""); }
export const SETTLED_KEY = "hs300:settled:v5";
const LEGACY_SETTLED_V4 = "hs300:settled:v4";
const LEGACY_SETTLED_KEY = "hs300:settled:v3";
const HISTORY_CHECK_MS = 5 * 60000;

function chinaNow(now) { return new Date(now.getTime() + 8 * 3600000); }
async function readSettled(env, now) {
  try {
    const raw = await env?.H30269_KV?.get(SETTLED_KEY)
      || await env?.H30269_KV?.get(LEGACY_SETTLED_V4)
      || await env?.H30269_KV?.get(LEGACY_SETTLED_KEY);
    const cached = raw ? JSON.parse(raw) : null;
    const age = now.getTime() - Date.parse(cached?.cached_at);
    // Validated historical observations do not expire at 15:10 or overnight.
    // They are the baseline for an incremental update, even during an outage.
    if (!cached || !Number.isFinite(age) || age < 0) return null;
    const s = cached.series;
    if (!s || s.dates.length < 750 || ![s.pe, s.tr, s.spread].every((v) => Array.isArray(v) && v.length === s.dates.length && v.every(Number.isFinite))) return null;
    if (!s.dates.every((d, i) => validDate(d) && (i === 0 || d > s.dates[i - 1])) ||
      !s.pe.every((v) => v > 0) || !s.tr.every((v) => v > 0)) return null;
    if (!(cached.settled_price > 0) || !(cached.bond_last > 0) || !validDate(cached.bond_date || "")) return null;
    return cached;
  } catch { return null; }
}

async function writeSettled(env, value) {
  try { await env?.H30269_KV?.put(SETTLED_KEY, JSON.stringify(value)); } catch { /* best effort */ }
}

export async function buildHs300Result(env = null, { now = new Date(), signal, forceCheck = false } = {}) {
  const cn = chinaNow(now), end = compact(cn);
  // Fetch the quote and daily history concurrently, with a shared cancellation
  // signal. Fixed history start keeps the expanding window stable over time.
  const quotePromise = latestQuote(signal, now);
  let settled = await readSettled(env, now);
  let historySource = "cache";
  let historyError = null;
  const checkedAge = now.getTime() - Date.parse(settled?.checked_at || settled?.cached_at);
  const hydrateChart = settled && !settled.price_rows?.length && !settled.chart_checked_at;
  if (settled && (forceCheck || checkedAge >= HISTORY_CHECK_MS || hydrateChart)) {
    try {
      // Re-read a small overlap so delayed publications and recent revisions
      // can be reconciled without redownloading the entire research sample.
      const start = compact(new Date(dayStamp(settled.series.dates.at(-1)) - 14 * 86400000));
      const priceStart = settled.price_rows?.length ? start : compact(new Date(now.getTime() - 1500 * 86400000));
      const [prices, totals, latestBond] = await Promise.all([
        fetchCsiSeries("000300", priceStart, end, 8000, signal),
        fetchCsiSeries("H00300", start, end, 8000, signal),
        fetchRecentBond(signal),
      ]);
      const complete = (r) => r.date < end || (r.date === end && cn.getUTCHours() * 60 + cn.getUTCMinutes() >= 15 * 60 + 10);
      // Use real dated bond observations stored in bond_recent; only fall back
      // to settled.bond_date -> bond_last when upgrading a legacy cache entry.
      const bond = {};
      if (settled.bond_recent && typeof settled.bond_recent === "object") {
        for (const [d, value] of Object.entries(settled.bond_recent)) {
          if (validDate(d) && value > 0) bond[d] = Number(value);
        }
      } else if (validDate(settled.bond_date) && settled.bond_last > 0) {
        const legacyCutoff = compact(new Date(dayStamp(start) - 14 * 86400000));
        for (let i = 0; i < settled.series.dates.length; i += 1) {
          const d = settled.series.dates[i];
          if (d >= legacyCutoff) bond[d] = +(100 / settled.series.pe[i] - settled.series.spread[i]).toFixed(6);
        }
      }
      for (const [d, value] of Object.entries(latestBond)) if (d <= end) bond[d] = value;
      const recentCutoff = compact(new Date(dayStamp(end) - 60 * 86400000));
      const bondRecent = Object.fromEntries(Object.entries(bond).filter(([d]) => d >= recentCutoff));
      const priceRows = prices.filter((r) => complete(r) && r.date >= start), trRows = totals.filter(complete);
      const recent = alignSeries(priceRows, trRows, bond);
      if (!recent.dates.length || recent.dates.at(-1) < settled.series.dates.at(-1)) {
        throw new Error("数据源尚未返回完整的最近日线，保留已确认历史");
      }
      const recentDates = new Set(recent.dates);
      if (settled.series.dates.some((d) => d >= recent.dates[0] && !recentDates.has(d))) {
        throw new Error("最近日线存在缺口，保留已确认历史");
      }
      const series = {};
      const firstRecent = recent.dates[0];
      const cut = settled.series.dates.findIndex((d) => d >= firstRecent);
      for (const field of ["dates", "tr", "pe", "spread"]) {
        series[field] = [...settled.series[field].slice(0, cut < 0 ? undefined : cut), ...recent[field]];
      }
      const last = series.dates.at(-1);
      const bondDate = Object.keys(bond).sort().filter((d) => d <= last).at(-1);
      if (!bondDate) throw new Error("缺少最近日线对应的国债收益率");
      settled = { ...settled, series, settled_price: priceRows.find((r) => r.date === last)?.close,
        bond_last: bond[bondDate], bond_date: bondDate, bond_recent: bondRecent, checked_at: now.toISOString(),
        cached_at: now.toISOString(), last_error: null, chart_checked_at: now.toISOString(),
        latest_bond: (() => { const d = Object.keys(bond).sort().filter((d) => d <= end).at(-1); return d ? { as_of: d, value: bond[d] } : null; })(),
        price_rows: [...new Map([...(settled.price_rows || []), ...prices.filter(complete)].map((r) => [r.date, r])).values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-900) };
      await writeSettled(env, settled);
      historySource = "incremental";
    } catch (error) {
      historyError = error.message;
      // Back off after a failure too. A slow source must not cause every
      // subsequent reader to repeat the same request storm.
      settled = { ...settled, checked_at: now.toISOString(), chart_checked_at: now.toISOString(), last_error: historyError };
      await writeSettled(env, settled);
      historySource = "cache-fallback";
    }
  }
  if (!settled) {
    const [priceRaw, trRaw, bondRaw] = await Promise.all([
      fetchCsiSeries("000300", "20100101", end, 18000, signal),
      fetchCsiSeries("H00300", "20100101", end, 18000, signal),
      fetchBond10y(signal),
    ]);
    const complete = (r) => r.date < end || (r.date === end && cn.getUTCHours() * 60 + cn.getUTCMinutes() >= 15 * 60 + 10);
    const priceRows = priceRaw.filter(complete), trRows = trRaw.filter(complete);
    const bond = Object.fromEntries(Object.entries(bondRaw).filter(([d]) => d <= end));
    const series = alignSeries(priceRows, trRows, bond);
    if (series.dates.length < 750) throw new Error(`历史不足: ${series.dates.length}`);
    const last = series.dates.at(-1);
    const bondDate = Object.keys(bond).sort().filter((d) => d <= last).at(-1);
    const recentCutoff = compact(new Date(dayStamp(end) - 60 * 86400000));
    const bondRecent = Object.fromEntries(Object.entries(bond).filter(([d]) => d >= recentCutoff));
    settled = { series, settled_price: priceRows.find((r) => r.date === last)?.close,
      bond_last: bond[bondDate], bond_date: bondDate, bond_recent: bondRecent, cached_at: now.toISOString(), checked_at: now.toISOString(), last_error: null };
    settled.price_rows = priceRows.slice(-900);
    const newestBond = Object.keys(bond).sort().at(-1);
    settled.latest_bond = { as_of: newestBond, value: bond[newestBond] };
    await writeSettled(env, settled);
    historySource = "live";
  }
  const quote = await quotePromise;
  return resultFromSettled(settled, quote, { now, historySource, historyError: historyError || settled.last_error });
}

export function resultFromSettled(settled, quote = null, { now = new Date(), historySource = "cache", historyError = null } = {}) {
  const series = settled.series;
  const last = series.dates.length - 1;
  const details = buildSignalDetail(series);
  const signals = details.map((row) => (row ? row.consensus_exposure : null));
  const rfAnnual = DEFAULT_CONFIG.execution.risk_free_annual || 0;
  const run = runBacktest(series, undefined, signals, 1);
  const m = metrics(run.curve, 252, rfAnnual);
  const cur = details[last];
  const windows = {};
  for (const [key, w] of Object.entries(cur.windows)) {
    windows[key] = { label: w.label, pe_percentile: w.pePercentile, erp_percentile: w.erpPercentile, exposure: w.exposure };
  }
  const today = compact(chinaNow(now));
  const intraday = quote && quote.date === today && quote.date >= series.dates[last] && quote.level > 0 ? quote : null;
  const cn = chinaNow(now), minute = cn.getUTCHours() * 60 + cn.getUTCMinutes();
  const quoteTime = intraday?.time?.match(/(\d{1,2}):(\d{2})/);
  const quoteAge = quoteTime ? minute - (Number(quoteTime[1]) * 60 + Number(quoteTime[2])) : Infinity;
  const marketSession = (minute >= 570 && minute <= 690) || (minute >= 780 && minute <= 900);
  const live = Boolean(intraday && marketSession && quoteAge >= 0 && quoteAge <= 15);
  const quality = dashboardQuality({ price_asof: series.dates[last], bond: { as_of: settled.bond_date } }, now, historyError);
  const first = series.dates.indexOf(m.start);
  const buyHold = series.dates.slice(first).map((d, i) => [d, series.tr[first + i] / series.tr[first]]);
  const table = valuationTable(series, settled.settled_price);
  const conditional = quality.analysis_available ? conditionalLevels(series, settled.settled_price, settled.bond_last, DEFAULT_CONFIG, { detail: cur, prevStates: cur.next_state }) : null;
  // Locked-flat diagnostics: how long has every window wanted exposure while the
  // model path itself sits flat?  The repair rule needs min_closes of these.
  const repairCfg = repairConfig(DEFAULT_CONFIG);
  let floorPositiveCloses = 0;
  for (let k = last; k >= 0; k -= 1) {
    const w = details[k] ? windowExposures(details[k], windowNames(DEFAULT_CONFIG)) : null;
    if (!w || Math.min(...w) <= 0) break;
    floorPositiveCloses += 1;
  }
  const modelExposure = run.exposures.length ? run.exposures[run.exposures.length - 1] : 0;
  const floorExposure = cur.min_exposure;
  const reentryRepair = {
    enabled: repairCfg.enabled,
    min_closes: repairCfg.minCloses,
    flat_threshold: repairCfg.flatThreshold,
    target: repairCfg.target,
    floor_exposure: floorExposure,
    target_exposure: Number.isFinite(floorExposure) && floorExposure > 0
      ? repairTarget(windowExposures(cur, windowNames(DEFAULT_CONFIG)), 0, floorPositiveCloses) : null,
    as_of: series.dates[last],
    applicable: cur.agreed === false && Number.isFinite(floorExposure) && floorExposure > 0,
    floor_positive_closes: floorPositiveCloses,
    ready: repairCfg.enabled && cur.agreed === false && Number.isFinite(floorExposure) && floorExposure > 0
      && floorPositiveCloses >= repairCfg.minCloses,
    model_path_exposure: +modelExposure.toFixed(4),
    model_path_below_floor: Number.isFinite(floorExposure) && modelExposure < floorExposure - repairCfg.flatThreshold,
    note: "三窗口分歧时 HOLD 会冻结现仓。若你的实际仓位已空仓（<=5%），且三个窗口全部想要 >0 的仓位并连续满足 min_closes 个收盘日，"
      + "应按最保守窗口补回一档；这条规则只补锁死状态，不改变任何严格共识信号。",
  };
  const average = run.exposures.reduce((a, b) => a + b, 0) / run.exposures.length;
  const matched = buyHold.map(([d, nav]) => [d, 1 - average + average * nav]);
  const result = {
    model_version: DEFAULT_CONFIG.version,
    as_of: series.dates[last], price_asof: series.dates[last],
    quote_status: live ? "盘中报价仅供观察" : "已收盘数据",
    history_source: historySource, live, intraday,
    input_checked_at: settled.checked_at || settled.cached_at,
    source_warning: historyError,
    price_index: { code: "000300", level: settled.settled_price },
    total_return_index: { code: "H00300", level: series.tr[last] },
    pe: +series.pe[last].toFixed(4),
    pe_percentile: +percentileOfHistory(series.pe.slice(0, -1), series.pe[last]).toFixed(2),
    erp: +series.spread[last].toFixed(4),
    erp_percentile: +percentileOfHistory(series.spread.slice(0, -1), series.spread[last]).toFixed(2),
    bond: { value: settled.bond_last, as_of: settled.bond_date }, quality,
    windows, consensus: { agreed: cur.agreed, exposure: cur.consensus_exposure, vote: cur.vote, span: cur.span, min_exposure: cur.min_exposure, max_exposure: cur.max_exposure },
    target_exposure: cur.consensus_exposure, execution: confirmationState(signals),
    reentry_repair: reentryRepair,
    ...table, conditional_levels: conditional,
    backtest: { cagr_calendar_pct: m.cagrCalendarPct, max_drawdown_pct: m.maxDrawdownPct,
      sharpe: m.sharpe, sharpe_zero_rf: m.sharpeZeroRf, trades: run.steps.length, avg_exposure: +average.toFixed(4),
      locked_days: run.lockedDays, repair_days: run.repairDays,
      start: m.start, end: m.end, buy_hold: metrics(buyHold, 252, rfAnnual), budget_comparison: metrics(matched, 252, rfAnnual) },
    chart: { dates: series.dates.slice(-500), price: series.tr.slice(-500), pe: series.pe.slice(-500), exposure: run.exposures.slice(-500) },
    disclosures: [
      "仓位以沪深300策略专用资金池为分母，不是家庭总资产；本页面未读取你的真实持仓。",
      "当前分析根据最新点位即时估算PE、ERP与三窗口目标（含±2.0分位回滞缓冲）；它是盘中辅助判断，未完成的当日日线不会计作收盘确认。历史回测仍使用收盘信号、次日收盘成交，不能作为盘中交易业绩。",
      "三窗口均有足够历史且目标一致才给目标仓位；分歧仅表示模型不调仓，不能据此断言市场没有投资优势。",
      "v2.6 起加入锁死修复：若账户已空仓而三窗口全部想要 >0 的仓位并连续满足 5 个收盘日，按最保守窗口补回一档。"
        + "同口径实测代价为年化 9.77% → 9.39%（最大回撤不变），换取锁死天数 362 → 27。",
      "研究参数在同一历史样本中检验，没有干净独立盲测期或经核实的实盘业绩。历史回测不代表未来收益。",
      `v2.6 回测使用 H00300 全收益指数，按实际日历天数扣除 ETF 年化管理托管费 0.20%、计入闲置现金年化收益 `
        + `${(DEFAULT_CONFIG.execution.cash_yield_annual * 100).toFixed(2)}%（当前10年国债 ${settled.bond_last.toFixed(2)}%）、`
        + "交易单边费用 5bp；夏普比率按扣除 1.8% 无风险利率的超额收益估算。现金收益假设高于当前国债时，回测年化偏乐观。",
      "等初始预算比较中的比例来自事后平均仓位，不是波动率匹配，也不是可提前获得的最优比例。最大回撤不代表未来亏损上限。",
    ],
  };
  result.analysis = liveAnalysis(settled, quote, now, { stateAtEnd: cur.next_state });
  if (historyError) {
    result.analysis.quality.can_decide = false;
    result.analysis.quality.reason = "历史基准本次核验失败，当前点位测算保留供参考";
  }
  result.price_chart = buildPriceChart(settled.price_rows || [], quote, now);
  return result;
}
