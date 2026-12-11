/** Helpers de interfaz compartidos por la aplicación. */
export const $ = (selector) => document.querySelector(selector);

export function log(text, kind = "info") {
  const createRow = () => {
    const row = document.createElement("li"); const time = document.createElement("time"); const body = document.createElement("span");
    time.dateTime = new Date().toISOString();
    time.textContent = new Intl.DateTimeFormat("es-MX", { timeStyle: "medium" }).format(new Date());
    body.textContent = `[${kind.toUpperCase()}] ${text}`; row.append(time, body); return row;
  };
  const section = $(".app-panel.is-active")?.id;
  const activityId = ({ "panel-sensors": "sensor-activity-log", "panel-camera": "camera-activity-log", "panel-control": "control-activity-log", "panel-voice": "voice-activity-log", "panel-mapping": "sensor-activity-log" })[section];
  const activity = activityId && document.getElementById(activityId);
  const general = $("#event-log");
  for (const list of new Set([activity, general].filter(Boolean))) {
    list.prepend(createRow());
    while (list.children.length > 30) list.lastElementChild.remove();
  }
}

export function service(name, state, text) {
  const element = document.querySelector(`[data-service="${name}"]`);
  if (!element) return;
  element.dataset.state = state;
  element.querySelector("[data-service-value]").textContent = text;
  element.title = text;
}

export function switchPanel(name, focus = false) {
  const safetyPanel = document.querySelector(".camera-local-control");
  if (name === "sensors" && safetyPanel) document.querySelector("#panel-sensors .sensor-stage")?.after(safetyPanel);
  if (name === "control" && safetyPanel) document.querySelector("#panel-control .camera-controls")?.prepend(safetyPanel);
  if (name === "camera" && safetyPanel) document.querySelector("#panel-camera .camera-stage")?.after(safetyPanel);
  for (const button of document.querySelectorAll(".view-tab")) {
    const active = button.dataset.panel === name;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1;
    document.getElementById(button.getAttribute("aria-controls")).hidden = !active;
    if (active && focus) button.focus();
  }
}

export function bindTabs(onSwitch = null) {
  const tabs = [...document.querySelectorAll(".view-tab")];
  const activate = (panel, focus = false) => {
    switchPanel(panel, focus);
    onSwitch?.(panel);
  };
  tabs.forEach((button, index) => {
    button.addEventListener("click", () => activate(button.dataset.panel));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      activate(tabs[target].dataset.panel, true);
    });
  });
}

/** Feature detection only. Actual permission is requested by the camera button. */
export async function checkBrowser() {
  const secure = window.isSecureContext || ["localhost", "127.0.0.1", "::1"].includes(location.hostname);
  const supported = secure && Boolean(navigator.mediaDevices?.getUserMedia)
    && typeof HTMLCanvasElement !== "undefined" && typeof WebSocket !== "undefined";
  let permission = "sin solicitar";
  if (navigator.permissions?.query) {
    try { permission = (await navigator.permissions.query({ name: "camera" })).state; }
    catch { /* Safari y algunos navegadores no exponen el estado antes de pedir acceso. */ }
  }
  return { secure, supported, permission };
}
