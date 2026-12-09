import { toast } from "/static/v2/motion.js";

const KEY = "v2.festive";
const CAISHEN = "/static/v2/assets/caishen.png";

// Festive decorations stay out of the numbers: they rest in empty areas and
// only animate when the user records an execution.
export function initFestive() {
  const button = document.querySelector("#festiveBtn");
  const coins = document.querySelector("#coins");
  const action = document.querySelector("#action");
  let on = false;
  try {
    on = localStorage.getItem(KEY) === "1";
  } catch {}
  const apply = () => {
    document.body.classList.toggle("festive-off", !on);
    if (button) button.setAttribute("aria-pressed", String(on));
  };
  apply();
  button?.addEventListener("click", () => {
    on = !on;
    try { localStorage.setItem(KEY, on ? "1" : "0"); } catch {}
    apply();
  });
  const restart = (node, name) => {
    if (!node) return;
    node.classList.remove(name);
    void node.offsetWidth;
    node.classList.add(name);
  };
  return {
    celebrate(message) {
      if (!on) {
        toast(message);
        return;
      }
      const image = document.createElement("img");
      image.className = "toast-caishen";
      image.src = CAISHEN;
      image.alt = "";
      image.setAttribute("aria-hidden", "true");
      toast(message, image);
      restart(coins, "drop");
      restart(action, "celebrate");
    },
  };
}

