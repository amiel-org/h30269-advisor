# -*- coding: utf-8 -*-
"""Verification suite for the HS300 v2.0 model.

Covers: allocation boundaries, grid safety, account conservation, prefix
invariance (no look-ahead), earn-then-trade ordering, gradual step execution,
and confirmation gating.
"""
from __future__ import annotations

import unittest
import copy

from data import align
from model import (Account, Config, Series, build_signals, erp_gate_with_hysteresis,
                   interval_returns, ladder_exposure, ladder_with_hysteresis,
                   metrics, percentile_of_history, quantize_down, run_backtest,
                   target_exposure)
from model import HOLD, window_targets, repair_target, window_exposures

CFG = Config.load()


class TestAllocation(unittest.TestCase):
    def test_partial_windows_are_not_consensus(self):
        raw = copy.deepcopy(CFG.raw)
        raw["indicators"]["percentile_windows"][0]["min_obs"] = 1
        detail = window_targets([10], [5], 10, 5, Config(raw))
        self.assertFalse(detail["agreed"])
        self.assertEqual(detail["consensus_exposure"], HOLD)

    def test_nonfinite_values_rejected(self):
        with self.assertRaises(ValueError):
            percentile_of_history([10], float("nan"))
        with self.assertRaises(ValueError):
            target_exposure(float("inf"), 50, CFG)

    def test_ladder_boundaries(self):
        lad = CFG.ladder
        cases = [(100, 0.0), (70, 0.0), (69.99, 0.125), (60, 0.125),
                 (59.99, 0.375), (50, 0.375), (49.99, 0.625), (40, 0.625),
                 (39.99, 0.875), (30, 0.875), (29.99, 1.0), (0, 1.0)]
        for pct, expected in cases:
            self.assertAlmostEqual(ladder_exposure(pct, lad), expected, places=9,
                                   msg=f"PE pct {pct}")

    def test_ladder_monotone_decreasing(self):
        # Higher PE percentile = more expensive = exposure must not increase.
        lad = CFG.ladder
        prev = 1.0
        for pct in [i / 10 for i in range(0, 1001)]:
            cur = ladder_exposure(pct, lad)
            self.assertLessEqual(cur, prev + 1e-12)
            prev = cur

    def test_quantize_down_only(self):
        self.assertAlmostEqual(quantize_down(0.36, 0.125), 0.25)
        self.assertAlmostEqual(quantize_down(0.375, 0.125), 0.375)
        self.assertAlmostEqual(quantize_down(0.999, 0.125), 0.875)
        self.assertAlmostEqual(quantize_down(0.0, 0.125), 0.0)
        self.assertAlmostEqual(quantize_down(1.0, 0.125), 1.0)

    def test_target_never_exceeds_gate(self):
        for pe_pct in range(0, 101, 5):
            for erp_pct in range(0, 101, 5):
                t = target_exposure(pe_pct, erp_pct, CFG)
                gate = max(0.0, min(1.0, (erp_pct - CFG.gate_lo) / (CFG.gate_hi - CFG.gate_lo)))
                self.assertLessEqual(t, gate + 1e-12)
                self.assertLessEqual(t, ladder_exposure(pe_pct, CFG.ladder) + 1e-12)
                # discretisation: result sits exactly on the grid
                self.assertAlmostEqual(t / CFG.grid, round(t / CFG.grid), places=6)

    def test_percentile_excludes_current(self):
        self.assertAlmostEqual(percentile_of_history([1, 2, 3], 2), 200 / 3)

    def test_hysteresis_suppresses_small_boundary_whipsaw(self):
        lad = CFG.ladder
        # Holding 0.625 (PE < 50%): small uptick to 51.5% stays at 0.625 under ±2.0pp buffer,
        # while crossing >= 52.0% steps down to 0.375.
        self.assertAlmostEqual(ladder_with_hysteresis(51.5, lad, 0.625, 2.0), 0.625, places=9)
        self.assertAlmostEqual(ladder_with_hysteresis(52.1, lad, 0.625, 2.0), 0.375, places=9)
        # Holding 0.375 (PE >= 50%): small dip to 48.5% stays at 0.375, < 48.0% steps up to 0.625.
        self.assertAlmostEqual(ladder_with_hysteresis(48.5, lad, 0.375, 2.0), 0.375, places=9)
        self.assertAlmostEqual(ladder_with_hysteresis(47.9, lad, 0.375, 2.0), 0.625, places=9)
        # ERP gate hysteresis keeps gate unchanged inside ±2.0pp buffer
        prev_gate = 0.5  # corresponds to erp_pct = 40.0 on [20, 60]
        self.assertAlmostEqual(erp_gate_with_hysteresis(41.5, 20.0, 60.0, prev_gate, 2.0), 0.5, places=9)
        self.assertAlmostEqual(erp_gate_with_hysteresis(38.5, 20.0, 60.0, prev_gate, 2.0), 0.5, places=9)
        self.assertGreater(erp_gate_with_hysteresis(43.0, 20.0, 60.0, prev_gate, 2.0), 0.5)

    def test_calendar_day_cash_yield_and_etf_drag(self):
        eq_ret, cash_ret = interval_returns(100.0, 100.0, 365, CFG)
        self.assertLess(eq_ret, 0.0)
        self.assertGreater(cash_ret, 0.015)
        m = metrics([("20250101", 1.0), ("20250601", 1.05), ("20260101", 1.12)], risk_free_annual=0.018)
        self.assertIsNotNone(m["sharpe"])
        self.assertIsNotNone(m["sharpe_zero_rf"])
        self.assertLess(m["sharpe"], m["sharpe_zero_rf"])


class TestAccount(unittest.TestCase):
    def test_post_fee_weight_matches_target(self):
        for start_w in (0.0, 0.3, 0.8, 1.0):
            for target in (0.0, 0.125, 0.375, 1.0):
                a = Account(equity=start_w, cash=1 - start_w)
                a.rebalance_to(target, CFG.fee)
                self.assertAlmostEqual(a.weight, target, places=10)

    def test_fee_reduces_nav_and_cash_stays_positive(self):
        a = Account(equity=0.0, cash=1.0)
        a.rebalance_to(0.5, CFG.fee)
        self.assertLess(a.nav, 1.0)
        # notional is solved so the POST-fee weight is exactly 0.5
        notional = 0.5 / (1 + CFG.fee * 0.5)
        self.assertAlmostEqual(a.nav, 1.0 - notional * CFG.fee, places=12)
        self.assertAlmostEqual(a.weight, 0.5, places=12)
        self.assertGreaterEqual(a.cash, 0.0)

    def test_no_free_lunch_on_full_round_trip(self):
        a = Account(equity=0.0, cash=1.0)
        a.rebalance_to(1.0, CFG.fee)
        a.rebalance_to(0.0, CFG.fee)
        self.assertLess(a.nav, 1.0)


class TestLookAhead(unittest.TestCase):
    def test_prefix_invariance(self):
        """Truncating the future must not change past signals."""
        series = align()
        full = build_signals(series, CFG)
        for cut in (701, 1000, 1500, 2500):
            head = Series(dates=series.dates[:cut], tr=series.tr[:cut],
                          pe=series.pe[:cut], spread=series.spread[:cut])
            self.assertEqual(build_signals(head, CFG), full[:cut])

    def test_future_price_change_does_not_move_past_signals(self):
        series = align()
        full = build_signals(series, CFG)
        mutated = Series(dates=list(series.dates), tr=list(series.tr),
                         pe=list(series.pe), spread=list(series.spread))
        mutated.tr[-1] *= 3.0
        mutated.pe[-1] *= 3.0
        self.assertEqual(build_signals(mutated, CFG)[:-1], full[:-1])

    def test_no_trade_earns_same_day_return(self):
        """A jump on the first eligible day must NOT be captured: position is 0."""
        dates = ["20200101", "20200102", "20200103", "20200106"]
        tr = [1.0, 2.0, 2.0, 2.0]          # +100% jump on day 1
        pe = [10.0, 10.0, 10.0, 10.0]
        spread = [5.0, 5.0, 5.0, 5.0]
        series = Series(dates=dates, tr=tr, pe=pe, spread=spread)
        signals = [0.0, 1.0, 1.0, 1.0]     # cheap signal only known from day 1
        r = run_backtest(series, CFG, signals=signals, lag=0)
        # Interval (0,1] is earned with weight 0, so the doubling is NOT captured.
        # NAV may only drop by the small entry fee, never approach 2.0.
        self.assertLess(r.curve[1][1], 1.001)
        self.assertGreater(r.curve[1][1], 0.999)

    def test_earn_then_trade_ordering(self):
        series = align()
        signals = build_signals(series, CFG)
        first = next(i for i, s in enumerate(signals) if s is not None)
        r = run_backtest(series, CFG, signals=signals, lag=1)
        self.assertEqual(r.exposures[0], 0.0)
        self.assertGreaterEqual(r.steps[0].date, series.dates[first + 1])


class TestExecution(unittest.TestCase):
    def test_sell_confirmation_exact_dates(self):
        s = Series(dates=["20260105", "20260106", "20260107", "20260108", "20260109", "20260112"],
                   tr=[1] * 6, pe=[10] * 6, spread=[5] * 6)
        run = run_backtest(s, CFG, signals=[1, 1, 0, 0, 0, 0], lag=1)
        self.assertEqual(next(x.date for x in run.steps if x.kind == "sell"), "20260109")
        reset = run_backtest(s, CFG, signals=[1, 0, HOLD, 0, 0, 0], lag=1)
        self.assertEqual(next(x.date for x in reset.steps if x.kind == "sell"), "20260112")

    def test_metrics_scale_invariance_and_single_observation(self):
        a = metrics([("20250101", 1), ("20260101", 2)])
        b = metrics([("20250101", 5), ("20260101", 10)])
        self.assertEqual(a["cagr_calendar_pct"], b["cagr_calendar_pct"])
        self.assertEqual(a["cagr_252_pct"], b["cagr_252_pct"])
        self.assertIsNone(metrics([("20250101", 1)])["cagr_252_pct"])

    def test_gradual_steps_one_grid_per_day(self):
        series = align()
        signals = [1.0] * len(series)          # force full target immediately
        r = run_backtest(series, CFG, signals=signals, lag=0)
        for st in r.steps[:6]:
            self.assertLessEqual(st.weight_after - st.weight_before, CFG.step + 1e-9)

    def test_deadband_blocks_small_moves(self):
        series = align()
        target = 0.375
        signals = [target] * len(series)
        r = run_backtest(series, CFG, signals=signals, lag=0)
        for st in r.steps[1:]:
            self.assertGreater(abs(st.target - st.weight_before), CFG.deadband)

    def test_sell_confirmation_is_slower_than_buy(self):
        self.assertGreaterEqual(CFG.sell_confirm, CFG.buy_confirm)

    def test_metrics_on_empty(self):
        self.assertEqual(metrics([]), {})

    def test_metrics_drawdown_is_from_peak(self):
        curve = [("20200101", 1.0), ("20200102", 1.5), ("20200103", 1.2)]
        m = metrics(curve)
        self.assertAlmostEqual(m["max_drawdown_pct"], (1.2 / 1.5 - 1) * 100, places=4)


class TestReentryRepair(unittest.TestCase):
    """The locked-flat defect: HOLD froze the position even below every window."""

    DATES = ["20260105", "20260106", "20260107", "20260108", "20260109", "20260112",
             "20260113", "20260114", "20260115", "20260116", "20260119", "20260120"]

    def series(self, n=12, tr=None):
        return Series(dates=self.DATES[:n], tr=tr or [1.0] * n,
                      pe=[10.0] * n, spread=[5.0] * n)

    def details(self, exposures, n=12):
        row = {"windows": {name: {"exposure": v}
                           for name, v in zip(CFG.window_names, exposures)}}
        return [row] * n

    def test_repair_lifts_a_locked_flat_account(self):
        s = self.series()
        run = run_backtest(s, CFG, signals=[HOLD] * 12, lag=0,
                           details=self.details((0.125, 0.375, 0.625)))
        self.assertGreater(len(run.steps), 0)
        self.assertEqual(run.steps[0].kind, "buy")
        self.assertAlmostEqual(run.steps[0].target, 0.125)
        self.assertGreater(run.repair_days, 0)
        self.assertGreater(run.locked_days, 0)

    def test_repair_waits_for_min_closes(self):
        s = self.series(n=5)                      # only 4 flat closes are observable
        run = run_backtest(s, CFG, signals=[HOLD] * 5, lag=0,
                           details=self.details((0.125, 0.375, 0.625), n=5))
        self.assertEqual(len(run.steps), 0)
        self.assertEqual(run.repair_days, 0)

    def test_repair_needs_every_window_to_want_exposure(self):
        s = self.series()
        run = run_backtest(s, CFG, signals=[HOLD] * 12, lag=0,
                           details=self.details((0.0, 0.375, 0.625)))
        self.assertEqual(len(run.steps), 0)

    def test_repair_never_overrides_a_real_consensus(self):
        s = self.series()
        run = run_backtest(s, CFG, signals=[0.375] * 12, lag=0,
                           details=self.details((0.125, 0.375, 0.625)))
        self.assertEqual(run.repair_days, 0)
        self.assertTrue(all(st.target == 0.375 for st in run.steps))

    def test_repair_can_be_switched_off_but_still_reports_the_defect(self):
        raw = copy.deepcopy(CFG.raw)
        raw["allocation"]["reentry_repair"]["enabled"] = False
        off = Config(raw)
        s = self.series()
        run = run_backtest(s, off, signals=[HOLD] * 12, lag=0,
                           details=self.details((0.125, 0.375, 0.625)))
        self.assertEqual(len(run.steps), 0)
        self.assertGreater(run.locked_days, 0)

    def test_repair_target_pure_function(self):
        self.assertIsNone(repair_target(None, 0.0, 99, CFG))
        self.assertIsNone(repair_target([0.125, 0.375, 0.625], 0.3, 99, CFG))
        self.assertIsNone(repair_target([0.0, 0.375, 0.625], 0.0, 99, CFG))
        self.assertIsNone(repair_target([0.125, 0.375, 0.625], 0.0, 1, CFG))
        self.assertAlmostEqual(repair_target([0.125, 0.375, 0.625], 0.0, 5, CFG), 0.125)
        self.assertIsNone(window_exposures(None, CFG.window_names))
        self.assertIsNone(window_exposures({"windows": {"full": {"exposure": None}}}, ["full"]))


class TestCleanExtremes(unittest.TestCase):
    """A 5% deadband used to leave an uncleanable stub below the grid."""

    DATES = ["20260105", "20260106", "20260107", "20260108", "20260109", "20260112",
             "20260113", "20260114", "20260115", "20260116", "20260119", "20260120"]

    def test_stub_is_cleared_when_the_target_is_zero(self):
        tr = [1.0, 1.0, 1.0, 1.0, 1.3, 1.3, 1.3, 1.3, 1.3, 1.3, 1.3, 1.3]
        s = Series(dates=self.DATES, tr=tr, pe=[10.0] * 12, spread=[5.0] * 12)
        signals = [0.125] * 4 + [0.0] * 8
        run = run_backtest(s, CFG, signals=signals, lag=0, details=[None] * 12)
        self.assertAlmostEqual(run.exposures[-1], 0.0, places=9)
        self.assertTrue(any(abs(st.weight_after) < 1e-9 for st in run.steps))

    def test_deadband_still_protects_non_extreme_targets(self):
        s = Series(dates=self.DATES, tr=[1.0] * 12, pe=[10.0] * 12, spread=[5.0] * 12)
        run = run_backtest(s, CFG, signals=[0.125] * 12, lag=0, details=[None] * 12)
        self.assertEqual(len(run.steps), 1)


class TestEndToEnd(unittest.TestCase):
    def test_run_produces_curve(self):
        series = align()
        signals = build_signals(series, CFG)
        r = run_backtest(series, CFG, signals=signals, lag=1)
        self.assertGreater(len(r.curve), 2000)
        self.assertGreater(len(r.steps), 10)
        self.assertGreater(r.turnover, 0.0)
        m = metrics(r.curve)
        self.assertLess(m["max_drawdown_pct"], 0.0)
        self.assertGreater(m["end_nav"], 0.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
