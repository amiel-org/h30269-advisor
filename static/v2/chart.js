// Candlestick + moving averages for the v2 desks. Uses the vendored Lightweight Charts build.
let chart = null;
let resize = null;

const COLOR = {
  up: "#F04438", down: "#17B26A", ma20: "#4C8DFF", ma60: "#F5A524", ma250: "#A78BFA",
  grid: "rgba(255,255,255,.05)", text: "#98A2B3", border: "rgba(255,255,255,.10)",
};

export function renderChart(box, { bars = [], ma = {}, levels = [], range = 132 } = {}) {
  const L = window.LightweightCharts;
  if (!L || !box) return null;
  if (resize) resize.disconnect();
  if (chart) chart.remove();
  box.replaceChildren();
  chart = L.createChart(box, {
    width: box.clientWidth,
    height: box.clientHeight || 340,
    layout: { background: { type: L.ColorType.Solid, color: "transparent" }, textColor: COLOR.text, fontSize: 11, fontFamily: getComputedStyle(document.body).fontFamily },
    grid: { vertLines: { color: COLOR.grid }, horzLines: { color: COLOR.grid } },
    rightPriceScale: { borderColor: COLOR.border, scaleMargins: { top: 0.12, bottom: 0.12 } },
    timeScale: { borderColor: COLOR.border, rightOffset: 6, barSpacing: 6 },
    crosshair: { mode: L.CrosshairMode.Normal },
    localization: { locale: "zh-CN" },
  });
  const candle = chart.addCandlestickSeries({
    upColor: COLOR.up, downColor: COLOR.down, borderUpColor: COLOR.up, borderDownColor: COLOR.down,
    wickUpColor: COLOR.up, wickDownColor: COLOR.down, priceLineVisible: true,
  });
  candle.setData(bars.map((bar) => (bar.candle_valid === false
    ? { time: bar.time }
    : { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close })));
  for (const [key, color, width] of [["ma20", COLOR.ma20, 1], ["ma60", COLOR.ma60, 1], ["ma250", COLOR.ma250, 2]]) {
    const values = ma[key];
    if (!Array.isArray(values)) continue;
    const line = chart.addLineSeries({ color, lineWidth: width, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    line.setData(bars.map((bar, i) => ({ time: bar.time, value: values[i] })).filter((point) => Number.isFinite(point.value)));
  }
  const last = bars.at(-1)?.close;
  for (const level of levels) {
    if (!(level.price > 0) || !(last > 0) || Math.abs(level.price / last - 1) > 0.15) continue;
    candle.createPriceLine({ price: level.price, color: level.color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: level.title });
  }
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, bars.length - range), to: bars.length + 5 });
  resize = new ResizeObserver(() => chart.applyOptions({ width: box.clientWidth, height: box.clientHeight || 340 }));
  resize.observe(box);
  return chart;
}


