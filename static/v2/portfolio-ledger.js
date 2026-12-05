const ASSET_KEYS = { hs300: "hs", h30269: "div" };

function cents(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value * 100);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

export function portfolioAmounts(positions) {
  if (positions.cash === null) return { empty: true, error: "请填写可用现金，无现金填 0。" };
  const hs = cents(positions.hs), div = cents(positions.div), cash = cents(positions.cash);
  const pending = cents(positions.pending ?? 0), tac = cents(positions.tac);
  const total = hs + div + cash + pending;
  if ([hs, div, cash, pending].includes(null) || !Number.isSafeInteger(total)) {
    return { error: "请核对持仓与现金金额。" };
  }
  if (positions.tac != null && (tac === null || tac > div)) return { error: "红利战术仓应介于 0 与红利总持仓之间。" };
  if (total <= 0) return { empty: true, error: "请填写持仓和可用现金。" };
  return { total: total / 100, value: { hs: hs / 100, div: div / 100, cash: cash / 100, pending: pending / 100, tac: tac === null ? null : tac / 100 } };
}

export function applyPortfolioFills(positions, fills, { tacticalLimit = null } = {}) {
  const snapshot = portfolioAmounts(positions);
  if (snapshot.error) return snapshot;
  if (!fills.length) return { pending: true };
  const before = snapshot.value;
  const next = Object.fromEntries(Object.entries(before).map(([key, value]) => [key, cents(value)]));
  let fees = 0;
  let coreSold = 0;
  let unknownTactical = false;
  const items = [];
  const seen = new Set();
  for (const fill of fills) {
    const { asset, direction, suggested_amount, proceedsAvailable } = fill;
    if (!Object.hasOwn(ASSET_KEYS, asset) || seen.has(asset) || ![1, -1].includes(direction)) return { error: "请核对成交资产和方向。" };
    seen.add(asset);
    const key = ASSET_KEYS[asset];
    const amount = cents(fill.amount);
    const fee = cents(fill.fee);
    if (!(amount > 0) || fee === null) return { error: "实际成交额需大于 0，费用需大于或等于 0。" };
    if (direction < 0 && fee > amount) return { error: "卖出费用不能大于成交金额。" };
    if (direction < 0 && amount > next[key]) return { error: "卖出金额超过该资产账面市值，请先核对市值。" };
    if (key === "div") {
      if (direction < 0 && next.tac !== null) {
        coreSold = Math.max(0, amount - next.tac);
        next.tac = Math.max(0, next.tac - amount);
      } else if (direction > 0 && (next.tac !== null || next.div === 0)) {
        const limit = cents(tacticalLimit);
        next.tac = limit === null ? null : (next.tac || 0) + Math.min(amount, Math.max(0, limit - (next.tac || 0)));
      }
    }
    next[key] += direction * amount;
    if (direction > 0) next.cash -= amount + fee;
    else if (proceedsAvailable) next.cash += amount - fee;
    else next.pending += amount - fee;
    if (![next[key], next.cash, next.pending].every(Number.isSafeInteger)) return { error: "金额超出可记账范围。" };
    if (key === "div") {
      if (next.div === 0) next.tac = 0;
      unknownTactical = next.tac === null;
    }
    const pendingProceeds = direction < 0 && !proceedsAvailable ? (amount - fee) / 100 : 0;
    items.push({ asset, amount: direction * amount / 100, fee: fee / 100, pending_proceeds: pendingProceeds, suggested_amount: suggested_amount ?? null });
    fees += fee;
  }
  if (next.cash < 0) return { error: "可用现金不足。请先确认可用卖出款并核对成交额与费用。" };
  const remaining = next.hs + next.div + next.cash + next.pending;
  if (remaining <= 0) return { error: "剩余资产金额需大于 0，请核对费用。" };
  return {
    before, items, fee: fees / 100, coreSold: coreSold / 100, unknownTactical,
    next: Object.fromEntries(Object.entries(next).map(([key, value]) => [key, value === null ? null : value / 100])),
    total: remaining / 100,
  };
}

export function samePortfolioAmounts(left, right) {
  return Boolean(left && right && (left.pending ?? 0) === (right.pending ?? 0) &&
    ["hs", "div", "cash", "tac"].every((key) => left[key] === right[key]));
}
