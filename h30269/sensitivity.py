# -*- coding: utf-8 -*-
"""Parameter robustness sweep for the H30269 model (read-only analysis tool).

Usage:  python h30269/sensitivity.py
Writes: h30269/reports/sensitivity.json
"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from backtest import load_config, load_dataset, simulate_h30269

HERE = Path(__file__).resolve().parent
OUT = HERE / "reports"
START = 1215


def run_with(cfg: dict, rows) -> dict:
    res = simulate_h30269(rows, cfg, mode="v3_2", init_core=0.50, start_idx=START)
    s = res["summary"]
    f = s["full"]
    trades = res["trades"]
    whip = 0
    import datetime as dt
    for i, t in enumerate(trades):
        if t["kind"] == "sell":
            for u in trades[i + 1:]:
                if u["kind"] == "buy":
                    d0 = dt.datetime.strptime(t["date"], "%Y%m%d").date()
                    d1 = dt.datetime.strptime(u["date"], "%Y%m%d").date()
                    if (d1 - d0).days <= 30:
                        whip += 1
                    break
    return {
        "cagr_calendar_pct": f["cagr_calendar_pct"],
        "max_drawdown_pct": f["max_drawdown_pct"],
        "sharpe": f["sharpe"],
        "buys": s["buys"],
        "sells": s["sells"],
        "avg_exposure_pct": s["avg_exposure_pct"],
        "sell_then_buy_within_30d": whip,
    }


def main() -> int:
    base = load_config()
    rows = load_dataset()
    b = run_with(base, rows)
    print(f"baseline  CAGR={b['cagr_calendar_pct']:.2f}%  MaxDD={b['max_drawdown_pct']:.2f}%  "
          f"ExSharpe={b['sharpe']:.3f}  buys={b['buys']} sells={b['sells']}  whipsaw={b['sell_then_buy_within_30d']}")

    def mutate(rel=None, sell=None, confirmation=None, execution=None, bond=None):
        def fn(cfg):
            if rel:
                cfg["thresholds"]["relative"].update(rel)
            if sell:
                cfg["thresholds"]["sell_confirmation"].update(sell)
            if confirmation:
                cfg["confirmation"].update(confirmation)
            if execution:
                cfg["execution"].update(execution)
            if bond:
                cfg["thresholds"]["bond"].update(bond)
        return fn

    sweeps = [
        ("relative thresholds", [
            ("strong_sell 5", mutate(rel={"strong_sell_min": 5.0})),
            ("baseline(7)", mutate()),
            ("strong_sell 9", mutate(rel={"strong_sell_min": 9.0})),
            ("buy_max -2", mutate(rel={"buy_max": -2.0})),
            ("buy_max -0.5", mutate(rel={"buy_max": -0.5})),
        ]),
        ("own-gain gates", [
            ("40d>=3", mutate(sell={"target_40d_return_min": 3.0})),
            ("baseline(5/8)", mutate()),
            ("40d>=8", mutate(sell={"target_40d_return_min": 8.0})),
            ("120d off", mutate(sell={"target_120d_return_min": 0.0})),
            ("120d>=5", mutate(sell={"target_120d_return_min": 5.0})),
            ("120d>=12", mutate(sell={"target_120d_return_min": 12.0})),
            ("120d>=15", mutate(sell={"target_120d_return_min": 15.0})),
        ]),
        ("confirmation closes", [
            ("tactical 1", mutate(confirmation={"tactical_overheat_closes": 1})),
            ("baseline(2/5)", mutate()),
            ("tactical 3", mutate(confirmation={"tactical_overheat_closes": 3})),
            ("core 3", mutate(confirmation={"core_overheat_closes": 3})),
            ("core 8", mutate(confirmation={"core_overheat_closes": 8})),
        ]),
        ("execution", [
            ("reduce 5pp", mutate(execution={"reduce_pct": 5})),
            ("baseline(10pp)", mutate()),
            ("reduce 15pp", mutate(execution={"reduce_pct": 15})),
            ("cooldown 3", mutate(execution={"cooldown_trading_days": 3})),
            ("cooldown 10", mutate(execution={"cooldown_trading_days": 10})),
        ]),
        ("bond support", [
            ("neutral 1.0/1.5", mutate(bond={"neutral_spread_min": 1.0, "neutral_multiple_min": 1.5})),
            ("baseline(1.2/1.8)", mutate()),
            ("neutral 1.5/2.0", mutate(bond={"neutral_spread_min": 1.5, "neutral_multiple_min": 2.0})),
        ]),
    ]

    out = []
    print()
    for name, cases in sweeps:
        print(f"[{name}]")
        block = {"parameter": name, "cases": []}
        for label, fn in cases:
            cfg = copy.deepcopy(base)
            fn(cfg)
            r = run_with(cfg, rows)
            block["cases"].append({"label": label, **r})
            print(f"   {label:<18} CAGR={r['cagr_calendar_pct']:>6.2f}%  MaxDD={r['max_drawdown_pct']:>7.2f}%  "
                  f"ExSh={r['sharpe']:>6.3f}  buys={r['buys']:>2} sells={r['sells']:>2}  whipsaw={r['sell_then_buy_within_30d']}")
        out.append(block)

    cagrs = [c["cagr_calendar_pct"] for s in out for c in s["cases"]]
    OUT.mkdir(exist_ok=True)
    (OUT / "sensitivity.json").write_text(json.dumps({
        "model_version": base["model_version"],
        "sample": [rows[START]["date"], rows[-1]["date"]],
        "baseline": b,
        "sweeps": out,
        "cagr_range_pct": [min(cagrs), max(cagrs)],
        "note": "单参数扰动，全部为样本内结果；用于判断结论对参数是否敏感，不构成样本外验证。",
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nCAGR across all perturbations: {min(cagrs):.2f}% .. {max(cagrs):.2f}%")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
