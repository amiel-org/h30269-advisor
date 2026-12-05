import assert from "node:assert/strict";
import test from "node:test";
import { PORTFOLIO_CONFIG } from "./lib/portfolio-model.js";
import { closeHs300Usable, hs300PortfolioView, liveHs300Usable, observedSessions, recentSameDirection, sessionsSince } from "../static/v2/decision.js";
import { applyPortfolioFills, portfolioAmounts, samePortfolioAmounts } from "../static/v2/portfolio-ledger.js";
import { calculatePortfolioPosition } from "../static/portfolio-position.js";

const windowValues = (values) => Object.fromEntries(["full", "10y", "5y"].map((key, i) => [key, { exposure: values[i], pe_percentile: 50 }]));
const confirmed = { target: 0.125, buy_confirmed: true, sell_confirmed: false, step_size: 0.125 };
const now = Date.parse("2026-12-07T14:41:00+08:00");
const hsClose = {
  as_of: "20261204", quality: { actionable: true, analysis_available: true },
  consensus: { agreed: true, exposure: 0.125 }, execution: confirmed,
  windows: windowValues([0.125, 0.125, 0.125]),
};
const hsLive = (target) => ({
  ...hsClose,
  analysis: { date: "20261207", time: "14:40:30", quality: { available: true, can_decide: true },
    consensus: { agreed: true, exposure: target }, windows: windowValues([target, target, target]) },
});
const divHold = { blocked: false, action_code: "hold" };
const divSell = { ...divHold, confirmed: true, action_code: "reduce_tactical_10", execution: { pct: 10 } };
const plan = (hs300, options, hs = 0, div = 30, h30269 = divHold) => calculatePortfolioPosition(
  { config: PORTFOLIO_CONFIG, sleeves: { hs300, h30269 } }, hs, div, 100000, options);

test("the live view preserves the official target and never manufactures a close confirmation", () => {
  const current = hs300PortfolioView(hsLive(0.375), "live", { now });
  assert.equal(current.execution, confirmed);
  assert.equal(current.consensus_exposure, 0.375);
  assert.equal(current.can_decide, true);
  assert.equal(plan(current).moves.hs300, 0);
  assert.equal(plan(hs300PortfolioView(hsLive(0.125), "live", { now }), {}, 30).moves.hs300, 0);
});

test("an intraday quote cannot enable a disabled or unconfirmed reentry", () => {
  const estimates = windowValues([0.125, 0.375, 0.625]);
  const hs = hsLive(0.375);
  hs.analysis = { ...hs.analysis, consensus: { agreed: false }, windows: estimates };
  hs.consensus = { agreed: false };
  hs.reentry_repair = { enabled: false, ready: false, floor_positive_closes: 5, min_closes: 5, flat_threshold: 0.05, target_exposure: 0.125 };
  assert.equal(plan(hs300PortfolioView(hs, "live", { now })).moves.hs300, 0);
  hs.reentry_repair.enabled = true;
  assert.equal(plan(hs300PortfolioView(hs, "live", { now })).moves.hs300, 0);
  hs.reentry_repair.ready = true;
  assert.equal(plan(hs300PortfolioView(hs, "live", { now })).moves.hs300, 0.0625);
});

test("cached quote loses validity at 3 minutes, during lunch, and on a later date", () => {
  assert.equal(liveHs300Usable(hsLive(0.125), now), true);
  assert.equal(liveHs300Usable(hsLive(0.125), now + 181_000), false);
  assert.equal(liveHs300Usable(hsLive(0.125), Date.parse("2026-12-07T12:00:00+08:00")), false);
  assert.equal(liveHs300Usable(hsLive(0.125), now + 86_400_000), false);
  assert.equal(closeHs300Usable(hsClose, Date.parse("2026-12-07T15:20:00+08:00")), false);
  assert.equal(closeHs300Usable({ ...hsClose, source_warning: "上游错误" }, now), false);
});

test("cooldown counts observed closed sessions and an intervening opposite trade cannot reset it", () => {
  const hs = { chart: { dates: ["20260930", "20261008", "20261009", "20261012", "20261013"] },
    price_chart: { bars: [{ time: "2026-10-08", provisional: false }, { time: "2026-10-14", provisional: true }] } };
  const sessions = observedSessions(hs);
  const entry = { trade_date: "2026-09-30", items: [{ asset: "hs300", amount: 8000 }] };
  const opposite = { trade_date: "2026-10-08", items: [{ asset: "hs300", amount: -2000 }] };
  assert.equal(sessionsSince(entry, sessions, "2026-10-13"), 4);
  assert.deepEqual(recentSameDirection([entry, opposite], "hs300", 1, sessions), { elapsed: 4, required: 5, last: "2026-09-30" });
  assert.equal(recentSameDirection([opposite, entry], "hs300", 1, [...sessions, "2026-10-14"]), null);
});

test("blocked sells and unsettled balances do not increase available buy room", () => {
  const hs = hs300PortfolioView(hsClose, "close", { now });
  const options = { divTacticalPctText: 10, availableCash: 0.08 };
  const result = plan(hs, options, 0, 30, divSell);
  assert.ok(result.moves.hs300 > 0 && result.moves.crossFunded > 0);
  assert.equal(plan(hs, { ...options, cashOnly: true }, 0, 30, divSell).moves.hs300, 0);
  const cooled = plan(hs, { ...options, cooldown: { h30269: { "-1": "同向冷却" } } }, 0, 30, divSell);
  assert.equal(cooled.moves.h30269, 0);
  assert.equal(cooled.moves.hs300, 0);
  assert.equal(cooled.sleeveReasons.h30269, "同向冷却");
  assert.equal(plan(hs, { ...options, cooldown: { hs300: { 1: "同向冷却" } } }, 0, 30, divSell).moves.hs300, 0);
});

test("blank tactical holdings are unknown and explicit zero does not offer tactical sales", () => {
  const hs = hs300PortfolioView(hsClose, "close", { now });
  assert.match(plan(hs, {}, 30, 30, divSell).sleeveReasons.h30269, /填写/);
  assert.match(plan(hs, { divTacticalPctText: "0" }, 30, 30, divSell).sleeveReasons.h30269, /可减仓位为 0/);
});

const holdings = { hs: 20000, div: 30000, cash: 50000, pending: 0, tac: 0 };
const red = (direction, amount, fee = 0, proceedsAvailable = false) =>
  ({ asset: "h30269", direction, amount, fee, proceedsAvailable });
const wide = (direction, amount, fee = 0) => ({ asset: "hs300", direction, amount, fee });

test("a single actual partial fill preserves cents and transfers only its commission out of NAV", () => {
  const result = applyPortfolioFills(holdings, [wide(1, 8000.11, 5.29)]);
  assert.deepEqual(result.next, { ...holdings, hs: 28000.11, cash: 41994.6 });
  assert.equal(result.items.length, 1);
  assert.equal(result.total, 99994.71);
  assert.ok(samePortfolioAmounts(portfolioAmounts(result.next).value, result.next));
});

test("a pending fund redemption remains in NAV and is unavailable to finance a buy", () => {
  const before = { ...holdings, cash: 0, tac: 2000 };
  const result = applyPortfolioFills(before, [red(-1, 4000, 5)]);
  assert.deepEqual(result.next, { ...before, div: 26000, pending: 3995, tac: 0 });
  assert.equal(result.coreSold, 2000);
  assert.equal(result.total, 49995);
  assert.match(applyPortfolioFills(before, [red(-1, 4000, 5), wide(1, 3990)]).error, /现金不足/);
  const available = applyPortfolioFills(before, [wide(1, 3990), red(-1, 4000, 5, true)]);
  assert.deepEqual(available.next, { ...result.next, hs: 23990, cash: 5, pending: 0 });
});

test("red buys replenish known tactical balance, never invent a split for existing unknown holdings", () => {
  const result = applyPortfolioFills(holdings, [red(1, 6000)], { tacticalLimit: 3000 });
  assert.equal(result.next.tac, 3000);
  const unknown = applyPortfolioFills({ ...holdings, tac: null }, [red(1, 6000)], { tacticalLimit: 3000 });
  assert.equal(unknown.next.tac, null);
  assert.equal(unknown.unknownTactical, true);
  assert.equal(applyPortfolioFills({ ...holdings, tac: null }, [red(-1, 30000)]).next.tac, 0);
});
