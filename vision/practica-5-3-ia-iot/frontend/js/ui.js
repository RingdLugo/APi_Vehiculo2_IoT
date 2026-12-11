export const $ = (selector) => document.querySelector(selector);
export function service(name, state, message) {
  const card = document.querySelector(`[data-service="${name}"]`); if (!card) return;
  card.dataset.state = state; card.querySelector("[data-value]").textContent = message;
}
export function log(message, kind = "info") {
  const row = document.createElement("li"); const time = document.createElement("time"); const text = document.createElement("span");
  time.dateTime = new Date().toISOString(); time.textContent = new Intl.DateTimeFormat("es-MX", { timeStyle: "medium" }).format(new Date());
  text.textContent = `[${kind.toUpperCase()}] ${message}`; row.append(time, text); $("#event-log").prepend(row);
  while ($("#event-log").children.length > 40) $("#event-log").lastElementChild.remove();
  if (window.parent !== window) {
    window.parent.postMessage({ type: "voice-activity", message: String(message), kind: String(kind), timestamp: Date.now() }, location.origin);
  }
}
