// Small motion helpers shared by the redesigned decision desk.
// Every helper degrades to an instant update when the user asks for reduced motion.
export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const easeOutQuart = (t) => 1 - (1 - t) ** 4;

export function roll(el, to, { duration = 720, format = (n) => String(Math.round(n)) } = {}) {
  const from = Number(el.dataset.value ?? 0);
  el.dataset.value = String(to);
  if (reducedMotion() || !Number.isFinite(from) || from === to) {
    el.textContent = format(to);
    return;
  }
  cancelAnimationFrame(Number(el.dataset.raf || 0));
  const start = performance.now();
  const frame = (now) => {
    const k = Math.min(1, (now - start) / duration);
    el.textContent = format(from + (to - from) * easeOutQuart(k));
    if (k < 1) el.dataset.raf = String(requestAnimationFrame(frame));
  };
  el.dataset.raf = String(requestAnimationFrame(frame));
}

export function viewTransition(update) {
  if (typeof document.startViewTransition === "function" && !reducedMotion()) {
    return document.startViewTransition(update);
  }
  update();
  return null;
}

export function toast(message, node = null) {
  const el = document.querySelector("#toast");
  if (!el) return;
  if (node) {
    const text = document.createElement("span");
    text.textContent = message;
    el.replaceChildren(node, text);
  } else {
    el.textContent = message;
  }
  el.classList.add("show");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 1900);
}

export function reveal(root = document) {
  document.documentElement.classList.add("motion");
  const items = [...root.querySelectorAll(".reveal")];
  if (reducedMotion() || !("IntersectionObserver" in window)) {
    items.forEach((node) => node.classList.add("in"));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("in");
      observer.unobserve(entry.target);
    }
  }, { threshold: 0.08 });
  items.forEach((node) => observer.observe(node));
}


