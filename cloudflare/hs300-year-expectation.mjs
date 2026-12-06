// One-year expectation for the HS300 sleeve.
//
// The headline CAGR is a twelve-year annualised number. This module answers the
// question a reader actually has: if an empty account follows the shipped rules
// for exactly one year, what did it end up with? It replays the production
// state machine from a fresh 100% cash account at many historical start dates
// and reports the distribution, plus a calendar-year table for the full path.
//
// Usage: node cloudflare/hs300-year-expectation.mjs [--write]
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, buildSignals, buildSignalDetail, runBacktest } from "./lib/hs300-model.js";
import { alignSeries } from "./lib/hs300-data.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const OUTPUT_PATH = join(root, "static/v2/hs300-year-expectation.json");
const WINDOW = 252; // trading days in one year
const STEP = 10; // one fresh start every 10 trading days

const round = (value, digits = 6) => (Number.isFinite(value) ? +value.toFixed(digits) : null);
const average = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const iso = (compact) => `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
const yearsBetween = (from, to) => (Date.parse(iso(to)) - Date.parse(iso(from))) / (365.25 * 86400000);
const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

function maxDrawdown(values) {
  let peak = values[0];
  let worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    worst = Math.min(worst, v / peak - 1);
  }
  return worst;
}

function freshYear(series, cfg, signals, details, startIndex) {
  const end = startIndex + WINDOW;
  const slice = {
    dates: series.dates.slice(startIndex, end),
    tr: series.tr.slice(startIndex, end),
    pe: series.pe.slice(startIndex, end),
    spread: series.spread.slice(startIndex, end),
  };
  const run = runBacktest(slice, cfg, signals.slice(startIndex, end), 1, details.slice(startIndex, end));
  if (!run.curve.length) return null;
  const [startDate] = run.curve[0];
  const [endDate, endNav] = run.curve.at(-1);
  const firstBuy = run.steps.find((step) => step.kind === "buy");
  return {
    start: startDate,
    end: endDate,
    strategy: endNav - 1,
    index: series.tr[end - 1] / series.tr[startIndex] - 1,
    avg_exposure: average(run.exposures),
    trades: run.steps.length,
    first_buy_days: firstBuy ? Math.round((Date.parse(iso(firstBuy.date)) - Date.parse(iso(startDate))) / 86400000) : null,
  };
}

export function buildYearExpectation(snapshot = JSON.parse(readFileSync(join(root, "raw_data.json"), "utf8")), cfg = DEFAULT_CONFIG) {
  const series = alignSeries(snapshot.price, snapshot.total_return, snapshot.bond10y);
  const details = buildSignalDetail(series, cfg);
  const signals = buildSignals(series, cfg);
  const full = runBacktest(series, cfg, signals, 1, details);
  if (!full.curve.length) throw new Error("no usable signal in the snapshot");

  const trByDate = new Map(series.dates.map((date, i) => [date, series.tr[i]]));
  const indexByDate = new Map(series.dates.map((date, i) => [date, i]));
  const exposureByDate = new Map(full.curve.map(([date], i) => [date, full.exposures[i]]));
  const start = full.curve[0][0];
  const end = full.curve.at(-1)[0];
  const endNav = full.curve.at(-1)[1];
  const span = yearsBetween(start, end);
  const indexSpan = series.tr.slice(indexByDate.get(start), indexByDate.get(end) + 1);

  const datesByYear = new Map();
  for (const date of series.dates) {
    const year = date.slice(0, 4);
    if (!datesByYear.has(year)) datesByYear.set(year, []);
    datesByYear.get(year).push(date);
  }
  const lastYear = series.dates.at(-1).slice(0, 4);
  const lastMonth = Number(series.dates.at(-1).slice(4, 6));
  const yearly = [];
  let previousNav = 1;
  let previousTr = trByDate.get(start);
  for (const year of [...new Set(full.curve.map(([date]) => date.slice(0, 4)))]) {
    const rows = full.curve.filter(([date]) => date.startsWith(year));
    if (!rows.length) continue;
    const [endDate, endYearNav] = rows.at(-1);
    yearly.push({
      year,
      strategy: round(endYearNav / previousNav - 1),
      index: round(trByDate.get(endDate) / previousTr - 1),
      avg_exposure: round(average(rows.map(([date]) => exposureByDate.get(date))), 4),
      trades: full.steps.filter((step) => step.date.startsWith(year)).length,
      // A year is partial when the sample does not cover it end to end: the first
      // year starts late, and the last year stops before December.
      partial: rows.length !== (datesByYear.get(year) || []).length || (year === lastYear && lastMonth < 12),
    });
    previousNav = endYearNav;
    previousTr = trByDate.get(endDate);
  }

  const windows = [];
  for (let s = 0; s + WINDOW <= series.dates.length; s += STEP) {
    const result = freshYear(series, cfg, signals, details, s);
    if (result) windows.push(result);
  }
  const sorted = [...windows].map((w) => w.strategy).sort((a, b) => a - b);
  const share = (predicate) => windows.filter(predicate).length / windows.length;
  const cashYield = cfg.execution.cash_yield_annual || 0;
  const fullCagr = endNav ** (1 / span) - 1;

  const firstYearEnd = full.curve.find(([date]) => date >= String(Number(start.slice(0, 4)) + 1) + start.slice(4));
  const latest = freshYear(series, cfg, signals, details, series.dates.length - WINDOW);
  const firstYear = firstYearEnd
    ? {
        start,
        end: firstYearEnd[0],
        strategy: round(firstYearEnd[1] - 1),
        index: round(trByDate.get(firstYearEnd[0]) / trByDate.get(start) - 1),
        avg_exposure: round(average(full.curve.filter(([date]) => date <= firstYearEnd[0]).map(([date]) => exposureByDate.get(date))), 4),
        trades: full.steps.filter((step) => step.date <= firstYearEnd[0]).length,
      }
    : null;

  return {
    kind: "hs300-one-year-expectation",
    config_version: cfg.version,
    // Not "data": the page loader unwraps a top-level data key as an API envelope.
    sample: { snapshot: "raw_data.json", start: series.dates[0], end: series.dates.at(-1), trading_days: series.dates.length },
    account: {
      start_state: "100% 现金、0 仓位",
      step_size: cfg.execution.step_size,
      deadband: cfg.execution.deadband,
      buy_confirm_closes: cfg.execution.buy_confirm_closes,
      sell_confirm_closes: cfg.execution.sell_confirm_closes,
      fee_one_way: cfg.execution.fee_one_way,
      etf_fee_annual: cfg.execution.etf_fee_annual || 0,
      cash_yield_annual: cashYield,
      timing: "收盘出信号，次一交易日收盘成交",
    },
    full_sample: {
      start,
      end,
      years: round(span, 4),
      cagr: round(fullCagr),
      end_nav: round(endNav, 4),
      avg_exposure: round(average(full.exposures), 4),
      trades: full.steps.length,
      index_cagr: round((indexSpan.at(-1) / indexSpan[0]) ** (1 / span) - 1),
      index_max_drawdown: round(maxDrawdown(indexSpan)),
    },
    yearly,
    one_year_from_empty: {
      window_trading_days: WINDOW,
      windows: windows.length,
      min: round(sorted[0]),
      p25: round(quantile(sorted, 0.25)),
      median: round(quantile(sorted, 0.5)),
      p75: round(quantile(sorted, 0.75)),
      max: round(sorted.at(-1)),
      share_negative: round(share((w) => w.strategy < 0), 4),
      share_below_cash: round(share((w) => w.strategy < cashYield), 4),
      share_at_or_above_full_cagr: round(share((w) => w.strategy >= fullCagr), 4),
      share_no_trade: round(share((w) => w.trades === 0), 4),
      median_avg_exposure: round(quantile([...windows].map((w) => w.avg_exposure).sort((a, b) => a - b), 0.5), 4),
      median_first_buy_days: quantile([...windows].filter((w) => w.first_buy_days !== null).map((w) => w.first_buy_days).sort((a, b) => a - b), 0.5),
    },
    model_first_year: firstYear,
    latest_window: latest && {
      start: latest.start,
      end: latest.end,
      strategy: round(latest.strategy),
      index: round(latest.index),
      avg_exposure: round(latest.avg_exposure, 4),
      trades: latest.trades,
    },
  };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replaceAll("\\", "/")}`).href) {
  const result = buildYearExpectation();
  if (process.argv.includes("--write")) {
    writeFileSync(OUTPUT_PATH, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`wrote ${OUTPUT_PATH}`);
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
