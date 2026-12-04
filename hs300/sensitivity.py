# -*- coding: utf-8 -*-
"""Parameter robustness sweep for the HS300 model (read-only analysis tool).

Every parameter was chosen on the same historical sample, so the single-path
CAGR is not evidence of an edge.  This script re-runs the whole engine under
one-at-a-time perturbations and reports how much the result moves.  A rule
whose CAGR collapses under a +-20% nudge is not a rule to trade on.

Usage:  python hs300/sensitivity.py
Writes: hs300/reports/sensitivity.json
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from data import align
from model import Config, build_signal_detail, metrics, run_backtest

HERE = Path(__file__).resolve().parent
OUT = HERE / "reports"


def run_with(raw: dict, series, details_cache=None):
    cfg = Config(raw)
    details = build_signal_detail(series, cfg)
    signals = [row["consensus_exposure"] if row is not None else None for row in details]
    res = run_backtest(series, cfg, signals, lag=1, details=details)
    m = metrics(res.curve, risk_free_annual=cfg.risk_free_annual)
    return {
        "cagr_calendar_pct": m["cagr_calendar_pct"],
        "max_drawdown_pct": m["max_drawdown_pct"],
        "sharpe": m["sharpe"],
        "trades": len(res.steps),
        "avg_exposure": round(sum(res.exposures) / len(res.exposures), 4),
        "locked_days": res.locked_days,
    }


def sweep(name: str, mutate, base_raw: dict, series) -> dict:
    rows = []
    for label, fn in mutate:
        raw = copy.deepcopy(base_raw)
        fn(raw)
        rows.append({"label": label, **run_with(raw, series)})
    return {"parameter": name, "cases": rows}


def main() -> int:
    base_raw = json.loads((HERE / "config.json").read_text(encoding="utf-8"))
    series = align()
    base = run_with(base_raw, series)
    print(f"baseline  CAGR={base['cagr_calendar_pct']:.2f}%  MaxDD={base['max_drawdown_pct']:.2f}%  "
          f"Sharpe={base['sharpe']:.3f}  trades={base['trades']}  locked={base['locked_days']}")

    def ladder_shift(delta):
        def fn(raw):
            for step in raw["allocation"]["pe_ladder"]:
                if step["min_pct"] > 0:
                    step["min_pct"] = max(0.0, min(95.0, step["min_pct"] + delta))
        return fn

    def gate_shift(delta):
        def fn(raw):
            g = raw["allocation"]["erp_gate"]
            g["lo"] = max(0.0, min(90.0, g["lo"] + delta))
            g["hi"] = max(g["lo"] + 5.0, min(100.0, g["hi"] + delta))
        return fn

    sweeps = [
        sweep("pe_ladder_thresholds", [
            ("-20pp", ladder_shift(-20)), ("-10pp", ladder_shift(-10)),
            ("baseline", lambda raw: None),
            ("+10pp", ladder_shift(10)), ("+20pp", ladder_shift(20)),
        ], base_raw, series),
        sweep("erp_gate_band", [
            ("lo-10/hi-10", gate_shift(-10)), ("lo-5/hi-5", gate_shift(-5)),
            ("baseline", lambda raw: None),
            ("lo+5/hi+5", gate_shift(5)), ("lo+10/hi+10", gate_shift(10)),
        ], base_raw, series),
        sweep("hysteresis_pp", [
            ("0", lambda r: r["allocation"].update(hysteresis={"pe_percentile_pp": 0.0, "erp_percentile_pp": 0.0})),
            ("1", lambda r: r["allocation"].update(hysteresis={"pe_percentile_pp": 1.0, "erp_percentile_pp": 1.0})),
            ("baseline", lambda raw: None),
            ("4", lambda r: r["allocation"].update(hysteresis={"pe_percentile_pp": 4.0, "erp_percentile_pp": 4.0})),
        ], base_raw, series),
        sweep("execution", [
            ("deadband 0.03", lambda r: r["execution"].update(deadband=0.03)),
            ("baseline", lambda raw: None),
            ("deadband 0.08", lambda r: r["execution"].update(deadband=0.08)),
            ("sell confirm 3", lambda r: r["execution"].update(sell_confirm_closes=3)),
            ("buy confirm 2", lambda r: r["execution"].update(buy_confirm_closes=2)),
        ], base_raw, series),
        sweep("reentry_repair", [
            ("off", lambda r: r["allocation"]["reentry_repair"].update(enabled=False)),
            ("min_closes 1", lambda r: r["allocation"]["reentry_repair"].update(min_closes=1)),
            ("baseline(5)", lambda raw: None),
            ("min_closes 20", lambda r: r["allocation"]["reentry_repair"].update(min_closes=20)),
            ("min_closes 60", lambda r: r["allocation"]["reentry_repair"].update(min_closes=60)),
            ("median target", lambda r: r["allocation"]["reentry_repair"].update(target="median_window")),
        ], base_raw, series),
    ]

    print()
    for s in sweeps:
        print(f"[{s['parameter']}]")
        for c in s["cases"]:
            print(f"   {c['label']:<16} CAGR={c['cagr_calendar_pct']:>6.2f}%  MaxDD={c['max_drawdown_pct']:>7.2f}%  "
                  f"Sharpe={c['sharpe']:>6.3f}  trades={c['trades']:>3}  locked={c['locked_days']:>4}")

    cagrs = [c["cagr_calendar_pct"] for s in sweeps for c in s["cases"]]
    OUT.mkdir(exist_ok=True)
    (OUT / "sensitivity.json").write_text(json.dumps({
        "config_version": base_raw["version"],
        "sample": [series.dates[0], series.dates[-1]],
        "baseline": base,
        "sweeps": sweeps,
        "cagr_range_pct": [min(cagrs), max(cagrs)],
        "note": "单参数扰动，全部为样本内结果；用于判断结论对参数是否敏感，不构成样本外验证。",
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nCAGR across all perturbations: {min(cagrs):.2f}% .. {max(cagrs):.2f}%")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
