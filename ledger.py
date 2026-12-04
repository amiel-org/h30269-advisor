#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地跟随台账：记录你的真实成交，核算"照着模型做到底赚没赚"。

设计边界（刻意保持很小）：
  * 只写本地 `data/ledger.json`，不联网、不上传、不读券商账户。
  * 收益用指数全收益序列核算（H20269 / H00300），不是你那只 ETF 的真实成交价；
    真实成交价只用于记录和对账。ETF 跟踪误差、溢价和费率不在核算内。
  * 现金按年化 1.80% 计息（可在 init 时改），与模型回测口径一致。

用法：
  python ledger.py init --pool 1000000 --hs300 0 --h30269 50 --cash 50
  python ledger.py record --asset h30269 --action sell --pct 10 --price 1.234 [--date 20261125] [--note "..."]
  python ledger.py list
  python ledger.py stats
  python ledger.py signals
  python ledger.py remove --id 3
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
STORE = ROOT / "data" / "ledger.json"

try:  # 中文输出在非 UTF-8 控制台上会乱码
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass
DEFAULT_CASH_YIELD = 0.018
FEE_ONE_WAY = 0.0005
ETF_FEE_ANNUAL = 0.002

ASSETS = {
    "h30269": {"label": "红利低波", "series": ["cache/H20269.json", "h30269/raw_data.json:H20269"]},
    "hs300": {"label": "沪深300", "series": ["raw_data.json:total_return"]},
}


# --------------------------------------------------------------------------- #
# storage
# --------------------------------------------------------------------------- #
def load() -> dict:
    if not STORE.exists():
        return {"initial": None, "trades": [], "next_id": 1}
    return json.loads(STORE.read_text(encoding="utf-8"))


def save(data: dict) -> None:
    STORE.parent.mkdir(parents=True, exist_ok=True)
    STORE.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


# --------------------------------------------------------------------------- #
# price series
# --------------------------------------------------------------------------- #
def _rows_from(path: Path, key: str | None) -> list[dict]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if key:
        raw = raw[key]
    if isinstance(raw, dict):
        for field in ("rows", "data", "items"):
            if isinstance(raw.get(field), list):
                raw = raw[field]
                break
    if not isinstance(raw, list):
        raise ValueError(f"{path} 不是可识别的行列表结构")
    rows = raw
    out = []
    for r in rows:
        date = str(r.get("date") or r.get("tradeDate") or "").replace("-", "")
        close = r.get("close") or r.get("closePrice")
        if len(date) == 8 and close is not None:
            out.append({"date": date, "close": float(close)})
    out.sort(key=lambda x: x["date"])
    return out


def load_series(asset: str) -> tuple[list[dict], str]:
    for spec in ASSETS[asset]["series"]:
        if ":" in spec:
            path, key = spec.split(":", 1)
        else:
            path, key = spec, None
        full = ROOT / path
        if full.exists():
            try:
                rows = _rows_from(full, key)
            except (KeyError, ValueError, TypeError):
                continue
            if len(rows) > 200:
                return rows, path
    raise SystemExit(f"找不到 {asset} 的价格序列，请先运行一次 python advisor.py 刷新缓存")


def series_map(rows: list[dict]) -> dict[str, float]:
    return {r["date"]: r["close"] for r in rows}


def last_on_or_before(mapping: dict[str, float], date: str) -> tuple[str, float]:
    keys = [d for d in mapping if d <= date]
    if not keys:
        raise SystemExit(f"日期 {date} 早于价格序列起点")
    d = max(keys)
    return d, mapping[d]


# --------------------------------------------------------------------------- #
# simulation
# --------------------------------------------------------------------------- #
def simulate(data: dict, cash_yield: float) -> dict:
    initial = data["initial"]
    if not initial:
        raise SystemExit("先运行 python ledger.py init 设定初始资金池和仓位")

    start = initial["date"]
    pool = float(initial["pool"])
    assets = list(ASSETS)
    sources = {}
    maps = {}
    for a in assets:
        rows, path = load_series(a)
        maps[a] = series_map(rows)
        sources[a] = {"path": path, "last_date": max(maps[a])}
    end = min(max(maps[a]) for a in assets)
    if end <= start:
        raise SystemExit(f"价格序列终点 {end} 不晚于台账起点 {start}，无法核算")

    dates = sorted({d for a in assets for d in maps[a] if start <= d <= end})
    holdings = {a: initial["weights"].get(a, 0.0) * pool for a in assets}
    cash = initial["cash"] * pool
    trades = sorted(data["trades"], key=lambda t: (t["date"], t["id"]))
    applied = []
    curve = []
    turnover = 0.0
    pending = list(trades)

    for i, date in enumerate(dates):
        if i > 0:
            prev = dates[i - 1]
            days = (dt.datetime.strptime(date, "%Y%m%d").date()
                    - dt.datetime.strptime(prev, "%Y%m%d").date()).days
            for a in assets:
                _, p0 = last_on_or_before(maps[a], prev)
                _, p1 = last_on_or_before(maps[a], date)
                holdings[a] *= (p1 / p0) * (1 - ETF_FEE_ANNUAL) ** (days / 365.25)
            cash *= (1 + cash_yield) ** (days / 365.25)
        nav = sum(holdings.values()) + cash
        while pending and pending[0]["date"] <= date:
            t = pending.pop(0)
            nav = sum(holdings.values()) + cash
            move = t["pct"] / 100.0 * nav
            sign = 1 if t["action"] == "buy" else -1
            notional = sign * move / (1 + FEE_ONE_WAY)
            holdings[t["asset"]] += notional
            cash -= notional + abs(notional) * FEE_ONE_WAY
            turnover += abs(notional) / nav
            applied.append({**t, "nav_at_trade": round(nav, 2),
                            "weight_after": round(holdings[t["asset"]] / max(1e-9, sum(holdings.values()) + cash), 4)})
        curve.append((date, sum(holdings.values()) + cash))

    def summarize(points):
        vals = [v for _, v in points]
        d0 = dt.datetime.strptime(points[0][0], "%Y%m%d").date()
        d1 = dt.datetime.strptime(points[-1][0], "%Y%m%d").date()
        years = (d1 - d0).days / 365.25
        peak, mdd = vals[0], 0.0
        for v in vals:
            peak = max(peak, v)
            mdd = min(mdd, v / peak - 1)
        rets = [vals[k] / vals[k - 1] - 1 for k in range(1, len(vals))]
        rf = (1 + cash_yield) ** (1 / 252) - 1
        ex = [r - rf for r in rets]
        mean = sum(ex) / len(ex) if ex else 0.0
        sd = math.sqrt(sum((r - mean) ** 2 for r in ex) / len(ex)) if ex else 0.0
        return {
            "start": points[0][0], "end": points[-1][0], "years": round(years, 3),
            "cagr_pct": round(((vals[-1] / vals[0]) ** (1 / years) - 1) * 100, 3) if years > 0 else None,
            "max_drawdown_pct": round(mdd * 100, 3),
            "sharpe": round(mean / sd * math.sqrt(252), 3) if sd > 0 else None,
            "end_nav": round(vals[-1], 2),
        }

    # benchmark: do nothing at all from the initial state
    frozen = []
    hold = {a: initial["weights"].get(a, 0.0) * pool for a in assets}
    c = initial["cash"] * pool
    for i, date in enumerate(dates):
        if i > 0:
            prev = dates[i - 1]
            days = (dt.datetime.strptime(date, "%Y%m%d").date()
                    - dt.datetime.strptime(prev, "%Y%m%d").date()).days
            for a in assets:
                _, p0 = last_on_or_before(maps[a], prev)
                _, p1 = last_on_or_before(maps[a], date)
                hold[a] *= (p1 / p0) * (1 - ETF_FEE_ANNUAL) ** (days / 365.25)
            c *= (1 + cash_yield) ** (days / 365.25)
        frozen.append((date, sum(hold.values()) + c))

    return {
        "actual": summarize(curve),
        "do_nothing": summarize(frozen),
        "applied_trades": applied,
        "unapplied_trades": pending,
        "turnover": round(turnover, 4),
        "cash_yield": cash_yield,
        "sources": sources,
        "pool": pool,
    }


# --------------------------------------------------------------------------- #
# commands
# --------------------------------------------------------------------------- #
def cmd_init(args) -> int:
    data = load()
    weights = {"hs300": args.hs300 / 100.0, "h30269": args.h30269 / 100.0}
    cash = args.cash / 100.0
    total = sum(weights.values()) + cash
    if abs(total - 1.0) > 1e-6:
        raise SystemExit(f"初始权重合计 {total*100:.2f}% 必须等于 100%")
    data["initial"] = {
        "date": args.date, "pool": args.pool, "weights": weights, "cash": cash,
        "cash_yield": args.cash_yield,
    }
    save(data)
    print(f"台账初始化：{args.date} 资金池 {args.pool:,.0f}  "
          f"沪深300 {args.hs300:.1f}%  红利低波 {args.h30269:.1f}%  现金 {args.cash:.1f}%")
    return 0


def cmd_record(args) -> int:
    data = load()
    if args.asset not in ASSETS:
        raise SystemExit(f"未知标的 {args.asset}，可选 {list(ASSETS)}")
    if args.action not in {"buy", "sell"}:
        raise SystemExit("action 只能是 buy 或 sell")
    if args.pct <= 0:
        raise SystemExit("pct 必须是正数（资金池百分点）")
    entry = {
        "id": data["next_id"], "date": args.date, "asset": args.asset,
        "action": args.action, "pct": args.pct, "price": args.price, "note": args.note,
    }
    data["trades"].append(entry)
    data["next_id"] += 1
    save(data)
    print(f"已记录 #{entry['id']}  {entry['date']}  {ASSETS[args.asset]['label']} "
          f"{'买入' if args.action == 'buy' else '卖出'} {args.pct} 个百分点  成交价 {args.price}")
    return 0


def cmd_list(args) -> int:
    data = load()
    if not data["trades"]:
        print("台账为空。用 python ledger.py record 记录真实成交。")
        return 0
    print(f"{'ID':>3}  {'日期':<10} {'标的':<8} {'方向':<5} {'百分点':>7} {'成交价':>10}  备注")
    for t in sorted(data["trades"], key=lambda x: (x["date"], x["id"])):
        print(f"{t['id']:>3}  {t['date']:<10} {ASSETS[t['asset']]['label']:<8} "
              f"{'买入' if t['action']=='buy' else '卖出':<5} {t['pct']:>7.2f} {t['price']:>10.4f}  {t.get('note') or ''}")
    return 0


def cmd_remove(args) -> int:
    data = load()
    before = len(data["trades"])
    data["trades"] = [t for t in data["trades"] if t["id"] != args.id]
    if len(data["trades"]) == before:
        raise SystemExit(f"没有 ID={args.id} 的记录")
    save(data)
    print(f"已删除 #{args.id}")
    return 0


def cmd_stats(args) -> int:
    data = load()
    if not data["initial"]:
        raise SystemExit("先运行 python ledger.py init")
    cash_yield = data["initial"].get("cash_yield", DEFAULT_CASH_YIELD)
    res = simulate(data, cash_yield)
    a, b = res["actual"], res["do_nothing"]
    print(f"核算区间 {a['start']} → {a['end']}（{a['years']} 年），现金收益假设 {cash_yield*100:.2f}%，"
          f"初始资金池 {res['pool']:,.0f}")
    for asset, meta in res["sources"].items():
        print(f"  {ASSETS[asset]['label']} 价格源 {meta['path']}（最新 {meta['last_date']}）")
    print()
    print(f"\n{'口径':<16}{'年化':>9}{'最大回撤':>11}{'夏普':>8}{'期末净值':>14}")
    for label, s in (("你的真实操作", a), ("初始仓位不动", b)):
        cagr = f"{s['cagr_pct']:.2f}%" if s["cagr_pct"] is not None else "n/a"
        sh = f"{s['sharpe']:.3f}" if s["sharpe"] is not None else "n/a"
        print(f"{label:<16}{cagr:>9}{s['max_drawdown_pct']:>10.2f}%{sh:>8}{s['end_nav']:>14,.0f}")
    if a["cagr_pct"] is not None and b["cagr_pct"] is not None:
        print(f"\n操作带来的年化增量：{a['cagr_pct'] - b['cagr_pct']:+.2f}pp")
    print(f"已应用交易 {len(res['applied_trades'])} 笔，累计换手 {res['turnover']:.2f} 倍")
    if res["unapplied_trades"]:
        print(f"警告：{len(res['unapplied_trades'])} 笔交易晚于价格序列终点，未计入核算："
              f"{[t['id'] for t in res['unapplied_trades']]}")
    print("\n注意：收益按指数全收益核算，不含你那只 ETF 的跟踪误差、溢价和实际费率。")
    return 0


def cmd_signals(args) -> int:
    latest = ROOT / "latest.json"
    if not latest.exists():
        raise SystemExit("没有 latest.json，先运行 python advisor.py")
    result = json.loads(latest.read_text(encoding="utf-8"))
    m, e = result["metrics"], result["evaluation"]
    print(f"红利低波 {result['model_version']}  {m['trade_date']}  置信度 {result['quality']['confidence']}")
    print(f"  结论：{e['decision']}（{e['action_code']}）")
    print(f"  原因：{e['reason']}")
    print(f"  Beta调整后差值 {m['beta_adjusted_spread_pct']:.2f}%  "
          f"自身40日 {m['target_40d_return_pct']:.2f}%  自身120日 {m.get('target_120d_return_pct', float('nan')):.2f}%")
    reports = sorted((ROOT / "reports").glob("h30269-*.json"))
    if reports:
        print(f"\n最近 {min(8, len(reports))} 次本地判定：")
        for path in reports[-8:]:
            r = json.loads(path.read_text(encoding="utf-8"))
            print(f"  {r['metrics']['trade_date']}  {r['evaluation']['action_code']:<22} {r['evaluation']['decision']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="本地跟随台账：记录真实成交并核算跟随收益")
    sub = p.add_subparsers(dest="cmd", required=True)

    i = sub.add_parser("init", help="设定初始资金池与仓位")
    i.add_argument("--pool", type=float, required=True, help="资金池总额（元）")
    i.add_argument("--hs300", type=float, default=0.0, help="沪深300 初始占比 %%")
    i.add_argument("--h30269", type=float, default=0.0, help="红利低波 初始占比 %%")
    i.add_argument("--cash", type=float, default=100.0, help="现金初始占比 %%")
    i.add_argument("--date", default=dt.date.today().strftime("%Y%m%d"))
    i.add_argument("--cash-yield", type=float, default=DEFAULT_CASH_YIELD)
    i.set_defaults(func=cmd_init)

    r = sub.add_parser("record", help="记录一笔真实成交")
    r.add_argument("--asset", required=True, choices=list(ASSETS))
    r.add_argument("--action", required=True, choices=["buy", "sell"])
    r.add_argument("--pct", type=float, required=True, help="资金池百分点，如 10 表示 10%%")
    r.add_argument("--price", type=float, required=True, help="实际成交价（仅记录用）")
    r.add_argument("--date", default=dt.date.today().strftime("%Y%m%d"))
    r.add_argument("--note", default="")
    r.set_defaults(func=cmd_record)

    sub.add_parser("list", help="列出全部记录").set_defaults(func=cmd_list)
    sub.add_parser("stats", help="核算跟随收益").set_defaults(func=cmd_stats)
    sub.add_parser("signals", help="查看模型最近判定").set_defaults(func=cmd_signals)
    rm = sub.add_parser("remove", help="删除一条记录")
    rm.add_argument("--id", type=int, required=True)
    rm.set_defaults(func=cmd_remove)
    return p


def main() -> int:
    args = build_parser().parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
