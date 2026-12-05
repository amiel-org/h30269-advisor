export const COOLDOWN_SESSIONS = 5;

export function chinaDay(value = Date.now()) {
  const date = new Date(Number(value) + 8 * 3600000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function isoDay(value) {
  if (typeof value !== "string") return null;
  if (/^\d{8}$/.test(value)) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export function observedSessions(hs300, dividendDates = []) {
  const dates = [...(hs300?.chart?.dates || []), ...dividendDates];
  for (const row of hs300?.price_chart?.bars || []) {
    if (!row.provisional) dates.push(row.time);
  }
  return [...new Set(dates.map(isoDay).filter(Boolean))].sort();
}

export function sessionsSince(entry, sessions, today = chinaDay()) {
  const start = isoDay(entry?.trade_date) ?? chinaDay(entry?.t);
  if (!start) return 0;
  return new Set(sessions.filter((date) => date > start && date <= today)).size;
}

export function recentSameDirection(list, asset, direction, sessions, required = COOLDOWN_SESSIONS) {
  const last = list.filter((entry) => entry?.items?.some((item) => item.asset === asset && Math.sign(item.amount) === direction))
    .reduce((latest, entry) => {
      const date = isoDay(entry.trade_date) ?? chinaDay(entry.t);
      return date && (!latest || date > latest) ? date : latest;
    }, null);
  if (!last) return null;
  const elapsed = sessionsSince({ trade_date: last }, sessions);
  return elapsed < required ? { elapsed, required, last } : null;
}

export function cooldownText(status) {
  return `同向成交后已确认 ${status.elapsed}/${status.required} 个交易日（上次 ${status.last}），继续等待。`;
}

export function liveHs300Usable(hs300, now = Date.now()) {
  const a = hs300?.analysis;
  return a?.quality?.can_decide === true && liveQuoteUsable(a.date, a.time, now);
}

export function liveQuoteUsable(day, clock, now = Date.now()) {
  const date = isoDay(day);
  if (!date || date !== chinaDay(now) || !/^\d{2}:\d{2}(:\d{2})?$/.test(clock || "")) return false;
  const time = clock.length === 5 ? `${clock}:00` : clock;
  const cn = new Date(now + 8 * 3600000);
  const minute = cn.getUTCHours() * 60 + cn.getUTCMinutes();
  const trading = cn.getUTCDay() >= 1 && cn.getUTCDay() <= 5 && ((minute >= 570 && minute < 690) || (minute >= 780 && minute < 900));
  const age = now - Date.parse(`${date}T${time}+08:00`);
  return trading && age >= -120000 && age <= 180000;
}

export function closeHs300Usable(hs300, now = Date.now()) {
  const closeDate = isoDay(hs300?.as_of);
  const today = chinaDay(now);
  const age = Date.parse(today) - Date.parse(closeDate ?? "");
  const cn = new Date(now + 8 * 3600000);
  const afterClose = cn.getUTCDay() >= 1 && cn.getUTCDay() <= 5 && cn.getUTCHours() * 60 + cn.getUTCMinutes() >= 910;
  return hs300?.quality?.actionable === true && !hs300.source_warning && !hs300.refresh_error &&
    age >= 0 && age <= 4 * 86400000 && (!afterClose || closeDate === today);
}

export function hs300PortfolioView(settled, mode, { now = Date.now(), fixture = false } = {}) {
  const live = mode === "live";
  const view = live ? settled.analysis || {} : settled;
  const windows = view.windows || {};
  const exposures = ["full", "10y", "5y"].map((key) => windows[key]?.exposure);
  const complete = exposures.every((v) => Number.isFinite(v) && v >= 0 && v <= 1);
  const c = view.consensus || {};
  const agreed = complete && c.agreed === true && exposures.every((v) => Math.abs(v - c.exposure) < 1e-9);
  const closeReady = fixture ? settled.quality?.actionable === true : closeHs300Usable(settled, now);
  return {
    available: live ? view.quality?.available === true : view.quality?.analysis_available === true,
    can_decide: closeReady && complete && (!live || liveHs300Usable(settled, now)),
    agreed,
    consensus_exposure: agreed ? c.exposure : "HOLD",
    window_min: complete ? Math.min(...exposures) : null,
    window_max: complete ? Math.max(...exposures) : null,
    windows,
    execution: settled.execution || {},
    reentry_repair: settled.consensus?.agreed === false && c.agreed === false ? settled.reentry_repair || null : null,
    pe_percentile: windows.full?.pe_percentile ?? view.pe_percentile ?? null,
    erp_percentile: windows.full?.erp_percentile ?? view.erp_percentile ?? null,
    pe: view.pe, erp: view.erp, price: live ? view.price : settled.price_index?.level,
    as_of: live ? view.date : settled.as_of, time: live ? view.time : null,
  };
}
