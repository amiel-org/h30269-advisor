import { roll, viewTransition, toast, reveal } from "/static/v2/motion.js";
import { initFestive } from "/static/v2/festive.js";

export { roll, viewTransition, toast, reveal, initFestive };
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const h = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...kids.flat().filter((kid) => kid !== null && kid !== undefined));
  return node;
};
export const money = (n) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(Math.round(n));
export const pct = (v, d = 1) => `${(v * 100).toFixed(d)}%`;
export const pad = (n) => String(n).padStart(2, "0");
export const day = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s);
export const num = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d }) : "--");
export const COOLDOWN_SESSIONS = 5; // portfolio/config.json rebalance.cooldown_trading_days

export const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

export async function getJson(path) {
  const response = await fetch(path, { cache: "no-store", headers: { Accept: "application/json" } });
  const body = await response.json();
  if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`);
  return body.data ?? body;
}

export function sessionsSince(t) {
  const start = new Date(t);
  const end = new Date();
  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  let n = 0;
  for (const d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
    const weekday = d.getDay();
    if (weekday >= 1 && weekday <= 5) n += 1;
  }
  return n;
}

export function stamp(t) {
  const d = new Date(t);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function cooldownNote(list, asset, direction) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i].items.find((x) => x.asset === asset);
    if (!item) continue;
    const sessions = sessionsSince(list[i].t);
    return Math.sign(item.amount) === direction && sessions < COOLDOWN_SESSIONS ? sessions : null;
  }
  return null;
}

export function logRows(list, describe) {
  if (!list.length) return [h("li", {}, h("span", { text: "还没有执行记录" }))];
  return list.slice(-5).reverse().map((entry) => h("li", {},
    h("span", { text: stamp(entry.t) }), h("span", { class: "num", text: describe(entry) })));
}

export function bindAmbient() {
  document.addEventListener("visibilitychange", () => document.body.classList.toggle("paused", document.hidden));
}

// The floating bar is only useful once the action card has scrolled away.
export function bindMobileBar() {
  if (!("IntersectionObserver" in window)) return;
  new IntersectionObserver(([entry]) => $("#mobilebar").classList.toggle("away", entry.isIntersecting), { threshold: 0.35 })
    .observe($("#action"));
}
