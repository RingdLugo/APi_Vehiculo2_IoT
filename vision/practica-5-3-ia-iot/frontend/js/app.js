import { CONFIG } from "../config.js";
import { AudioManager } from "./audio-manager.js";
import { AiClient } from "./ai-client.js?v=2";
import { ApiClient } from "./api-client.js?v=2";
import { VoiceCommandController } from "./command-controller.js?v=3";
import { ContinuousSpeechListener } from "./continuous-listener.js";
import { WsClient } from "./ws-client.js";
import { $, log, service } from "./ui.js?v=2";

const api = new ApiClient(); const ai = new AiClient(); const ws = new WsClient();
const continuousListener = new ContinuousSpeechListener({ language: "es-MX" });
const EMBEDDED_IN_VISION = new URLSearchParams(location.search).get("embed") === "1";
let commands = []; let rdsHealthWasReported = false; let reconnectCount = 0; let reconnectTimer = 0;
let intentionalDisconnect = false; let interpretGeneration = 0; let interpretAbort = null; let recordingClock = 0;
let localTextProposal = null;
let lastAcceptedCommand = null;
let parentContextQueue = Promise.resolve();
let parentDisarmPending = false;
let parentVoiceReady = !EMBEDDED_IN_VISION;
let continuousActive = false; let continuousEpoch = 0; let continuousQueue = Promise.resolve();
let continuousStartedAt = 0;
let continuousAbort = null; let lastContinuousTranscript = ""; let lastContinuousAt = 0;
const vehicleId = () => Number($("#vehicle-id").value) || CONFIG.defaultVehicleId;
const getReady = () => Boolean(api.token && commands.length && ws.isOpen && $("#physical-ready").checked && !$("#local-mode").checked && parentVoiceReady);
const controller = new VoiceCommandController({ api, getVehicleId: vehicleId, getCommands: () => commands, getReady });
const audio = new AudioManager({ onLevel: drawWaveform });

function updateSafety(message = "") {
  const badge = $("#control-state"); const state = controller.disarming ? "DETENIENDO" : continuousActive ? "ESCUCHANDO" : controller.armed ? "ARMADO" : $("#local-mode").checked ? "LOCAL" : "DESARMADO";
  badge.textContent = state; badge.dataset.state = state.toLowerCase();
  const arm = $("#arm-button"); arm.disabled = controller.armed ? false : !getReady();
  arm.textContent = controller.armed ? "Desarmar envío" : getReady() ? "Habilitar envío" : armBlockReason();
  const proposal = Boolean(controller.proposal || localTextProposal);
  $("#confirm-button").disabled = !proposal || (!$("#local-mode").checked && !controller.armed);
  $("#reject-button").disabled = !proposal;
  if (message) $("#proposal-status").textContent = message;
}

function armBlockReason() {
  if (EMBEDDED_IN_VISION && !parentVoiceReady) return "Esperando que Visión detenga los otros controles";
  if (!api.token) return "Inicia sesión para habilitar";
  if (!commands.length) return "Carga el catálogo API";
  if (!ws.isOpen) return "Esperando conexión WSS";
  if (!$("#physical-ready").checked) return "Confirma que el carrito está listo";
  if ($("#local-mode").checked) return "Desactiva modo local para enviar";
  return "Habilitar envío";
}

function renderCommands() {
  const list = $("#command-list"); list.replaceChildren();
  if (!commands.length) { const p = document.createElement("p"); p.textContent = "Los nombres y códigos se cargarán desde la API al iniciar sesión."; list.append(p); $("#catalog-status").textContent = "Sin catálogo"; return; }
  $("#catalog-status").textContent = `${commands.length} comandos reales de la unidad ${vehicleId()}`;
  for (const command of commands) {
    const chip = document.createElement("span"); chip.className = "command-chip";
    const strong = document.createElement("strong"); strong.textContent = String(command.nombre);
    const code = document.createElement("span"); code.textContent = `· código ${command.codigo}`;
    chip.append(strong, code); list.append(chip);
  }
}

function clearProposalView(message = "") {
  localTextProposal = null;
  $("#proposal-badge").textContent = "Sin propuesta";
  $("#proposal-command").textContent = "—"; $("#proposal-duration").textContent = "—";
  $("#proposal-json").textContent = "Sin propuesta";
  if (message) $("#proposal-status").textContent = message;
  updateSafety();
}

function showProposal(proposal, latency = null, local = false) {
  $("#transcript").textContent = proposal.transcripcion;
  $("#proposal-command").textContent = proposal.commandName ?? proposal.codigo;
  $("#proposal-duration").textContent = local ? "Solo simulada" : "Hasta otra orden o DETENER";
  $("#proposal-json").textContent = JSON.stringify({ valido: true, transcripcion: proposal.transcripcion, codigo: proposal.codigo, duracion_ms: proposal.duracion_ms }, null, 2);
  $("#proposal-badge").textContent = local ? "Prueba local" : "Pendiente de confirmar";
  $("#ai-latency").textContent = latency === null ? "Local" : `${latency} ms`;
  $("#proposal-status").textContent = local
    ? "Frase de texto reconocida localmente; al confirmar solo se simula, no se envía REST."
    : proposal.source === "catalog-command"
      ? "Orden clara validada contra el catálogo real; se enviará un comando individual."
    : "La IA solo propuso este movimiento. Revísalo y pulsa Confirmar y enviar.";
  if (proposal.source === "catalog-command") $("#ai-latency").textContent = "Catálogo";
  updateSafety();
}

function outputStateFor(proposal) {
  const name = String(proposal.commandName ?? proposal.codigo).toUpperCase();
  if (!["ACTIVAR_SONIDO", "ENCENDER_LED", "ACTIVAR_MODO"].includes(name)) return undefined;
  const phrase = normalizeSpeech(proposal.transcripcion ?? "");
  if (/\b(apaga|apagar|apagado|apagada|desactiva|desactivar|desactivado|desactivada)\b/.test(phrase)) return false;
  if (/\b(enciende|encender|encendido|encendida|prende|prender|prendido|prendida|activa|activar|activado|activada)\b/.test(phrase)) return true;
  throw new Error("La voz no dejó claro si quieres encender o apagar; repite la instrucción.");
}

function drawWaveform(level) {
  const canvas = $("#waveform"); const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1; canvas.width = Math.max(1, Math.round(rect.width * dpr)); canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext("2d"); ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#b849a5"; ctx.lineWidth = 3 * dpr; ctx.lineCap = "round"; ctx.beginPath();
  const mid = canvas.height / 2; const amp = Math.max(3 * dpr, Math.min(mid * .72, level * mid * 2.5));
  for (let x = 0; x < canvas.width; x += 5 * dpr) {
    const y = mid + Math.sin(x / (18 * dpr) + performance.now() / 160) * amp * (.35 + .65 * Math.sin(x / Math.max(1, canvas.width) * Math.PI));
    if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function updateRecordingTime() {
  if (!continuousActive) return;
  const seconds = Math.floor((performance.now() - continuousStartedAt) / 1000);
  const minutes = Math.floor(seconds / 60);
  $("#recording-time").textContent = String(minutes).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
  $("#audio-size").textContent = "Audio no guardado · órdenes procesadas por frase";
}

function setContinuousUi(active) {
  document.body.classList.toggle("recording", active);
  $("#record-button").disabled = active;
  $("#finish-button").disabled = !active;
  $("#recording-state").textContent = active ? "Escucha continua activa" : "Micrófono apagado";
  $("#wave-placeholder").style.display = "grid";
  $("#wave-placeholder strong").textContent = active ? "Escuchando continuamente" : "Escucha continua";
  $("#wave-placeholder span:last-child").textContent = active ? "Di Ali antes de cada instrucción. Di “Ali, finalizar” para terminar." : "Di “Ali, avanza” y una orden a la vez.";
  if (active) {
    continuousStartedAt = performance.now();
    $("#recording-time").textContent = "00:00";
    $("#audio-size").textContent = "Audio no guardado · órdenes procesadas por frase";
    clearInterval(recordingClock); recordingClock = setInterval(updateRecordingTime, 250);
  } else {
    clearInterval(recordingClock); recordingClock = 0;
    $("#recording-time").textContent = "00:00";
    $("#audio-size").textContent = "Audio no guardado";
  }
}

async function interpretAudio(blob, durationMs) {
  interpretAbort?.abort(); const generation = ++interpretGeneration; interpretAbort = new AbortController();
  $("#voice-status").textContent = "Enviando audio a la API auxiliar de IA…";
  $("#proposal-badge").textContent = "Interpretando…"; $("#transcript").textContent = "Esperando respuesta del proveedor…";
  service("ai", "checking", "Interpretando audio…");
  try {
    const proposal = await ai.interpret(blob, durationMs, $("#provider").value, api.token, vehicleId(), interpretAbort.signal);
    if (generation !== interpretGeneration) return;
    service("ai", "online", `Propuesta recibida · ${$("#provider").value}`);
    $("#voice-status").textContent = proposal.valido ? "Transcripción lista. Revisa la acción antes de confirmar." : "No reconocí una orden válida; no se enviará ningún movimiento.";
    $("#transcript").textContent = proposal.transcripcion;
    $("#ai-latency").textContent = `${proposal.latencyMs} ms`;
    if (!proposal.valido) {
      clearProposalView("La IA rechazó la frase; no hay comando para confirmar.");
      $("#transcript").textContent = proposal.transcripcion;
      log("La IA rechazó el audio: no se creó una orden.", "ia");
      if (controller.armed) $("#voice-status").textContent = "No se reconoció una orden. El envío sigue armado; vuelve a grabar o di ‘Ali, detener’.";
      return;
    }
    const current = controller.setProposal(proposal, "voice");
    const command = commands.find((item) => Number(item.id_comando) === current.commandId);
    if (!command) throw new Error("El comando dejó de estar en el catálogo activo.");
    showProposal({ ...current, commandName: `${command.nombre} · código ${command.codigo}` }, proposal.latencyMs);
    log(`IA propuso ${command.nombre} tras reconocer: ${proposal.transcripcion}`, "ia");
  } catch (error) {
    if (generation !== interpretGeneration || error.name === "AbortError") return;
    service("ai", "error", error.message.slice(0, 48)); $("#voice-status").textContent = error.message;
    clearProposalView(error.message); log(`Interpretación fallida: ${error.message}`, "error");
    if (controller.armed) $("#voice-status").textContent = `Falló la interpretación: ${error.message} El envío sigue armado; vuelve a grabar o di ‘Ali, detener’.`;
  } finally { if (generation === interpretGeneration) interpretAbort = null; }
}

function failCurrentProposal(reason) {
  interpretGeneration++; interpretAbort?.abort(); interpretAbort = null;
  controller.cancelProposal(reason); clearProposalView(reason);
}

async function disarmFromVision(reason) {
  stopContinuousUi(reason);
  parentDisarmPending = true;
  if (EMBEDDED_IN_VISION) window.parent.postMessage({ type: "voice-state", state: "disarming", message: reason }, location.origin);
  try { await controller.disarm(reason, { sendStop: controller.armed }); }
  finally {
    parentDisarmPending = false;
    if (EMBEDDED_IN_VISION) window.parent.postMessage({ type: "voice-state", state: "disarmed", message: reason }, location.origin);
  }
}

async function applyVisionContext(context) {
  parentVoiceReady = context.voiceReady === true;
  const nextToken = typeof context.token === "string" && context.token ? context.token : null;
  const nextVehicleId = Number(context.vehicleId) || CONFIG.defaultVehicleId;
  const changed = nextToken !== api.token || nextVehicleId !== vehicleId();
  $("#account-label").textContent = context.account || (nextToken ? "Cuenta Visión conectada" : "Sin sesión");
  if (changed && continuousActive) stopContinuousUi("Cambió la sesión o unidad principal; escucha finalizada.");
  if (!nextToken) {
    failCurrentProposal("La sesión principal de Visión se cerró.");
    if (controller.armed) await disarmFromVision("Sesión principal cerrada");
    ws.disconnect("Sesión principal cerrada"); api.logout(); commands = []; renderCommands();
    service("wss", "offline", "Conecta tu cuenta desde la página principal"); updateSafety(); return;
  }
  if (!changed) return;
  failCurrentProposal("Cambió la sesión o unidad principal; propuesta descartada.");
  if (controller.armed) await disarmFromVision("Cambio de sesión/unidad principal");
  ws.disconnect("Cambio de unidad principal"); api.logout(); api.token = nextToken;
  $("#vehicle-id").value = String(nextVehicleId);
  try {
    const [vehicle, catalog] = await Promise.all([api.vehicle(nextVehicleId), api.commands(nextVehicleId)]);
    if (api.token !== nextToken || vehicleId() !== nextVehicleId) return;
    if (!Array.isArray(catalog.data)) throw new Error("El catálogo real no llegó como lista.");
    commands = catalog.data.filter((item) => item && item.activo !== false && Number(item.activo ?? 1) === 1 && Number.isInteger(Number(item.id_comando)) && typeof item.nombre === "string");
    renderCommands(); ws.connect(nextVehicleId, api.token);
    service("api", "online", `Catálogo cargado · ${commands.length} comandos`);
    log(`Voz IA comparte la sesión de Visión para la unidad ${nextVehicleId}.`, "api");
  } catch (error) {
    commands = []; renderCommands(); service("api", "error", error.message.slice(0, 48)); log(`Voz IA no pudo cargar la sesión de Visión: ${error.message}`, "error");
  }
  updateSafety();
}

if (EMBEDDED_IN_VISION) {
  $("#login-button").hidden = true; $("#vehicle-id").disabled = true;
  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    parentContextQueue = parentContextQueue.then(async () => {
      if (event.data?.type === "vision-context") await applyVisionContext(event.data);
      if (event.data?.type === "vision-voice-ready") { parentVoiceReady = event.data.ready === true; updateSafety(); }
      if (event.data?.type === "clear-voice-activity") $("#event-log").replaceChildren();
      if (event.data?.type === "vision-disarm-voice") {
        parentVoiceReady = false;
        stopContinuousUi(event.data.reason || "Cambiaste de sección; escucha finalizada.");
        failCurrentProposal(event.data.reason || "Cambiaste de sección; propuesta cancelada.");
        if (audio.recording) audio.cancel();
        if (controller.armed) await disarmFromVision(event.data.reason || "Cambiaste de sección");
        updateSafety();
      }
    }).catch((error) => { log(`No se pudo sincronizar Voz IA con Visión: ${error.message}`, "error"); });
  });
  let previousHeight = 0;
  const publishFrameHeight = () => requestAnimationFrame(() => {
    const height = Math.ceil(document.documentElement.scrollHeight);
    if (Math.abs(height - previousHeight) < 2) return;
    previousHeight = height; window.parent.postMessage({ type: "voice-height", height }, location.origin);
  });
  new ResizeObserver(publishFrameHeight).observe(document.documentElement);
  window.addEventListener("load", publishFrameHeight); window.addEventListener("resize", publishFrameHeight);
}

controller.addEventListener("state", (event) => {
  const { state, message, extra } = event.detail;
  if (EMBEDDED_IN_VISION) window.parent.postMessage({ type: "voice-state", state: controller.disarming || parentDisarmPending ? "disarming" : continuousActive ? "listening" : controller.armed ? "armed" : "disarmed", message }, location.origin);
  if (state === "proposal") { $("#proposal-badge").textContent = "Pendiente de confirmar"; }
  if (state === "proposal-cancelled") {
    localTextProposal = null; $("#proposal-badge").textContent = "Sin propuesta";
    $("#proposal-command").textContent = "—"; $("#proposal-duration").textContent = "—"; $("#proposal-json").textContent = "Sin propuesta";
  }
  if (state === "sending") { $("#rest-status").textContent = "Enviando…"; }
  if (state === "accepted") {
    $("#rest-status").textContent = `HTTP ${extra.status} aceptado`;
    lastAcceptedCommand = { id: Number(extra.commandId), at: Date.now(), name: extra.commandName };
    log(message, "rest");
  }
  if (state === "stopping") { $("#rest-status").textContent = "Enviando DETENER…"; }
  if (state === "stop-accepted") { $("#rest-status").textContent = `HTTP ${extra.status} · DETENER`; log(message, "stop"); }
  if (state === "local") { $("#rest-status").textContent = "Sin solicitud · prueba local"; log(message, "local"); }
  if (["error", "stop-unavailable"].includes(state)) { $("#rest-status").textContent = message; log(message, "error"); }
  if (["error", "stop-unavailable", "disarmed"].includes(state) && continuousActive && !$("#local-mode").checked) {
    stopContinuousUi("El control se desarmó; inicia sesión y habilítalo de nuevo para seguir.");
  }
  $("#proposal-status").textContent = message;
  updateSafety();
});

ws.addEventListener("state", (event) => {
  const { state, message } = event.detail; service("wss", state, message);
  if (state === "online") { reconnectCount = 0; clearTimeout(reconnectTimer); log("Sesión WSS autorizada.", "wss"); }
  if (["offline", "error"].includes(state) && api.token && !intentionalDisconnect) {
    if (continuousActive) stopContinuousUi("WSS desconectado; escucha pausada por seguridad.");
    if (controller.armed) void controller.disarm("WSS desconectado · rearme manual requerido", { sendStop: true });
    if (!reconnectTimer && reconnectCount < 4) {
      const delay = Math.min(1000 * (2 ** reconnectCount), 8000); reconnectCount++;
      reconnectTimer = setTimeout(() => { reconnectTimer = 0; if (api.token) ws.connect(vehicleId(), api.token); }, delay);
    }
  }
  updateSafety();
});

ws.addEventListener("message", (event) => {
  const { payload, receivedAt } = event.detail; const type = payload?.tipo ?? "Mensaje WSS";
  const time = new Intl.DateTimeFormat("es-MX", { timeStyle: "medium" }).format(new Date(receivedAt));
  const receivedVehicle = Number(payload?.vehiculo_id);
  if (Number.isFinite(receivedVehicle) && receivedVehicle !== vehicleId()) return;
  $("#wss-event").textContent = `${type} · ${time}`;
  const receivedCommand = Number(payload?.comando_id);
  if (type === "movimiento_individual" && lastAcceptedCommand && receivedCommand === lastAcceptedCommand.id && Date.now() - lastAcceptedCommand.at < 30000) {
    log(`WSS confirma el evento de catálogo para ${lastAcceptedCommand.name} (comando ${receivedCommand}); no confirma ejecución física.`, "wss");
    lastAcceptedCommand = null;
  } else log(`WSS · ${type}`, "wss");
});

async function checkServices() {
  if (!CONFIG.voiceApiBaseUrl) service("ai", "offline", "Falta URL HTTPS");
  else {
    try {
      const health = await ai.health();
      const geminiReady = Boolean(health.providers_configured?.gemini);
      service("ai", health.status === "online" && geminiReady ? "online" : "error", geminiReady ? "Gemini disponible" : "Configura Gemini en el servidor");
    }
    catch (error) { service("ai", "error", error.message.slice(0, 45)); }
  }
  try {
    const { data } = await api.health(); service("api", "online", data?.api ?? data?.status ?? "API disponible");
    const database = data?.rds ?? data?.database ?? data?.db ?? data?.checks?.database;
    if (typeof database === "boolean" || typeof database === "string") {
      rdsHealthWasReported = true;
      const online = database === true || ["ok", "available", "disponible"].includes(String(database).toLowerCase());
      service("rds", online ? "online" : "error", String(database));
    } else { rdsHealthWasReported = false; service("rds", "unknown", "Sin verificar"); }
  } catch (error) { service("api", "error", error.message.slice(0, 45)); service("rds", "unknown", rdsHealthWasReported ? "Diagnóstico no disponible" : "Sin verificar"); }
}

$("#login-button").addEventListener("click", () => {
  if (api.token) {
    if (continuousActive) stopContinuousUi("Sesión cerrada; escucha finalizada.");
    intentionalDisconnect = true; void controller.disarm("Sesión cerrada", { sendStop: controller.armed });
    ws.disconnect("Sesión cerrada"); api.logout(); commands = []; renderCommands();
    $("#account-label").textContent = "Sin sesión"; $("#login-button").textContent = "Conectar cuenta";
    service("wss", "offline", "Sin sesión"); intentionalDisconnect = false; updateSafety(); return;
  }
  $("#login-error").textContent = ""; $("#login-dialog").showModal();
});

$("#close-login").addEventListener("click", () => $("#login-dialog").close());
$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const submit = $("#submit-login"); submit.disabled = true; submit.textContent = "Conectando…";
  try {
    const user = await api.login($("#email").value.trim(), $("#password").value);
    const id = vehicleId(); const [vehicle, catalog] = await Promise.all([api.vehicle(id), api.commands(id)]);
    if (!Array.isArray(catalog.data)) throw new Error("El catálogo real no llegó como lista.");
    commands = catalog.data.filter((item) => item && item.activo !== false && Number(item.activo ?? 1) === 1 && Number.isInteger(Number(item.id_comando)) && typeof item.nombre === "string");
    if (vehicle.data?.id_vehiculo !== undefined && Number(vehicle.data.id_vehiculo) !== id) throw new Error("El vehículo devuelto no coincide con la unidad seleccionada.");
    renderCommands(); $("#account-label").textContent = user?.nombre ?? user?.correo ?? $("#email").value.trim();
    $("#login-button").textContent = "Cerrar sesión"; ws.connect(id, api.token); $("#login-dialog").close();
    service("api", "online", `Catálogo cargado · ${commands.length} comandos`); log(`Sesión iniciada y catálogo real cargado para unidad ${id}.`, "api");
  } catch (error) { $("#login-error").textContent = error.message; log(`No se pudo iniciar sesión/cargar catálogo: ${error.message}`, "error"); }
  finally { submit.disabled = false; submit.textContent = "Conectar"; updateSafety(); }
});

$("#record-button").addEventListener("click", startContinuousListening);
$("#finish-button").addEventListener("click", finishContinuousListening);

const LOCAL_PHRASES = [
  [/\b(avanza|avanzar|adelante|mu[eé]vete hacia delante|mu[eé]vete hacia adelante|ve hacia delante|ve hacia adelante)\b/i, "AVANZAR"], [/\b(retrocede|retroceder|atr[aá]s|ve hacia atr[aá]s|mu[eé]vete hacia atr[aá]s)\b/i, "RETROCEDER"],
  [/\b(gira|girar)\s+(a\s+la\s+)?izquierda\b/i, "GIRAR_IZQUIERDA"], [/\b(gira|girar)\s+(a\s+la\s+)?derecha\b/i, "GIRAR_DERECHA"],
  [/\b(subir|sube|levanta)\s+(la\s+)?pala\b/i, "SUBIR_PALA"], [/\b(bajar|baja|desciende)\s+(la\s+)?(pala|cuchara|cuchar[oó]n|brazo)\b/i, "BAJAR_PALA"],
  [/\b(gira|girar|mueve|mover|desplaza)\s+(la\s+)?(pala|cabina|cuchara|brazo)\s+(hacia\s+)?(a\s+la\s+)?izquierda\b/i, "PALA_IZQUIERDA"], [/\b(gira|girar|mueve|mover|desplaza)\s+(la\s+)?(pala|cabina|cuchara|brazo)\s+(hacia\s+)?(a\s+la\s+)?derecha\b/i, "PALA_DERECHA"],
  [/\b(enciende|encender|activa|activar|apaga|apagar|desactiva|desactivar)\s+(el\s+)?sonido\b/i, "ACTIVAR_SONIDO"],
  [/\b(enciende|encender|prende|prender|activa|activar|apaga|apagar|desactiva|desactivar)\s+(la\s+|el\s+)?(luz|led|foco|focos)(\s+led)?\b/i, "ENCENDER_LED"],
  [/\b(luz|led|foco|focos)\s+(encendido|encendida|activado|activada|prendido|prendida|apagado|apagada|desactivado|desactivada)\b/i, "ENCENDER_LED"],
  [/\b(activa|activar|desactiva|desactivar)\s+(el\s+)?modo\b/i, "ACTIVAR_MODO"],
];

function normalizeSpeech(value) {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/\b(?:let\s+a\s+ti|ele\s+de|l\s*e\s*d)\b/g, "led")
    .replace(/[.,;:!?¿¡]+/g, " ").replace(/\s+/g, " ").trim();
}

function removeWakeWord(value) {
  return normalizeSpeech(value).replace(/^(?:(?:oye|hey)\s+)?ali\b\s*/, "").trim();
}

function isStopPhrase(value) {
  const phrase = removeWakeWord(value);
  return /\b(finalizar|finaliza|terminar|termina)(?:\s+(?:la\s+)?escucha)?\b/.test(phrase)
    || /\b(detener|deten|detente|apagate|para todo|deten todo|apaga todo|cancela movimiento|parada general)\b/.test(phrase);
}

function stopContinuousUi(reason) {
  continuousActive = false; continuousEpoch += 1;
  continuousAbort?.abort(); continuousAbort = null;
  continuousListener.stop();
  setContinuousUi(false);
  $("#continuous-transcript").textContent = reason;
  if (EMBEDDED_IN_VISION && !controller.armed) window.parent.postMessage({ type: "voice-state", state: controller.disarming ? "disarming" : "disarmed", message: reason }, location.origin);
  updateSafety(reason);
}

function simulateContinuousPhrase(transcript, action) {
  const matches = LOCAL_PHRASES.filter(([pattern]) => pattern.test(action));
  if (matches.length !== 1) {
    const message = matches.length ? "Escuché más de una acción; di una orden a la vez." : "No reconocí una acción. Intenta otra frase empezando con Ali.";
    $("#continuous-transcript").textContent = message; log(`${message} Texto: ${transcript}`, "local"); return;
  }
  const code = matches[0][1];
  localTextProposal = { codigo: code, commandName: code, transcripcion: transcript, duracion_ms: 500, local: true };
  showProposal(localTextProposal, null, true);
  $("#continuous-transcript").textContent = `Escuché: “${transcript}” · ${code} simulado en local.`;
  log(`Escucha continua local: ${code}; no se llamó a IA, REST ni WSS.`, "local");
}

function resolveCatalogPhrase(action) {
  const matches = LOCAL_PHRASES.filter(([pattern]) => pattern.test(action));
  if (matches.length !== 1) return { ambiguous: matches.length > 1 };
  const expectedName = matches[0][1];
  const command = commands.find((item) => normalizeSpeech(item.nombre).replace(/\s+/g, "_") === expectedName.toLowerCase());
  return command ? { command } : { missing: expectedName };
}

async function processContinuousPhrase(transcript, epoch) {
  if (!continuousActive || epoch !== continuousEpoch) return;
  const normalized = normalizeSpeech(transcript);
  if (!/^(?:(?:oye|hey)\s+)?ali\b/.test(normalized)) {
    $("#continuous-transcript").textContent = `Esperando “Ali”. Se oyó: “${transcript}”.`;
    return;
  }
  if (isStopPhrase(transcript)) {
    const armed = controller.armed;
    stopContinuousUi("Ali solicitó detener. Escucha finalizada.");
    failCurrentProposal("DETENER por voz: propuesta cancelada.");
    if (armed) await controller.disarm("Ali detener · DETENER prioritario", { sendStop: true });
    else if (!$("#local-mode").checked && api.token) await controller.stopDirect("Ali detener");
    else log("Ali detener reconocido en modo local; no se envió REST.", "local");
    return;
  }
  const action = removeWakeWord(transcript);
  if (!action) { $("#continuous-transcript").textContent = "Te escucho. Di una acción después de Ali."; return; }
  if ($("#local-mode").checked) { simulateContinuousPhrase(transcript, action); return; }
  if (!controller.armed) {
    $("#continuous-transcript").textContent = "Para enviar movimientos, inicia sesión, conecta WSS y habilita el envío antes de escuchar.";
    return;
  }
  const direct = resolveCatalogPhrase(action);
  if (direct.ambiguous) {
    const message = "Escuché más de una acción; di una orden a la vez.";
    $("#continuous-transcript").textContent = message; log(message, "local"); return;
  }
  if (direct.missing) {
    const message = `${direct.missing} no está disponible en el catálogo activo; no envié nada.`;
    $("#continuous-transcript").textContent = message; log(message, "error"); return;
  }
  const request = new AbortController(); continuousAbort = request;
  $("#continuous-transcript").textContent = direct.command ? `Validando “${transcript}” contra el catálogo…` : `Interpretando: “${transcript}”…`;
  if (!direct.command) service("ai", "checking", "Interpretando instrucción…");
  let sendingCommand = false;
  try {
    const proposal = direct.command
      ? { valido: true, transcripcion: transcript, codigo: direct.command.nombre, duracion_ms: 500, latencyMs: 0, source: "catalog-command" }
      : await ai.interpretText(transcript, $("#provider").value, api.token, vehicleId(), request.signal);
    if (!continuousActive || epoch !== continuousEpoch) return;
    if (!proposal.valido) {
      const activeNote = controller.motionActive ? "El último movimiento sigue activo." : "El envío permanece armado.";
      $("#continuous-transcript").textContent = `No se envió: ${proposal.transcripcion}. ${activeNote} Repite una orden clara o di “Ali, detener”.`;
      log(`La IA no encontró una orden válida: ${proposal.transcripcion}`, "ia"); return;
    }
    const current = controller.setProposal(proposal, direct.command ? "catalog-command" : "continuous-voice");
    const command = commands.find((item) => Number(item.id_comando) === current.commandId);
    if (!command) throw new Error("El comando ya no aparece en el catálogo activo.");
    showProposal({ ...current, commandName: `${command.nombre} · código ${command.codigo}` }, direct.command ? null : proposal.latencyMs);
    $("#continuous-transcript").textContent = `Orden reconocida: ${command.nombre}. Enviando por REST…`;
    sendingCommand = true;
    await controller.confirm({ localMode: false, outputState: outputStateFor(current) });
    if (direct.command) log(`Orden directa del catálogo: ${command.nombre}; se omitió la llamada a IA.`, "api");
    if (continuousActive && epoch === continuousEpoch) $("#continuous-transcript").textContent = `${command.nombre} sigue activo hasta la siguiente orden. Di “Ali, detener” o pulsa DETENER para parar.`;
  } catch (error) {
    if (epoch !== continuousEpoch || error.name === "AbortError") return;
    if (sendingCommand) {
      $("#continuous-transcript").textContent = `No se pudo enviar: ${error.message} La escucha sigue activa; di “Ali, detener” para parar.`;
      service("api", "error", error.message.slice(0, 45)); log(`Falló el envío REST: ${error.message}`, "error");
      if (controller.armed) {
        stopContinuousUi("Falló REST; escucha pausada por seguridad.");
        await controller.disarm("Falló REST · rearme manual requerido", { sendStop: true });
      }
    } else {
      const activeNote = controller.motionActive ? "El último movimiento sigue activo." : "El envío permanece armado.";
      $("#continuous-transcript").textContent = `No se reconoció la orden: ${error.message} ${activeNote} Repítela o di “Ali, detener”.`;
      service("ai", "error", error.message.slice(0, 45)); log(`Falló la interpretación de voz; el envío permanece armado: ${error.message}`, "error");
    }
  } finally { if (continuousAbort === request) continuousAbort = null; }
}

function queueContinuousPhrase(transcript) {
  const now = Date.now();
  if (transcript === lastContinuousTranscript && now - lastContinuousAt < 1600) return;
  lastContinuousTranscript = transcript; lastContinuousAt = now;
  const normalized = normalizeSpeech(transcript);
  const phrases = normalized.split(/\s+(?=(?:(?:oye|hey)\s+)?ali\b)/).filter(Boolean);
  const stopPhrase = phrases.find((phrase) => /^(?:(?:oye|hey)\s+)?ali\b/.test(phrase) && isStopPhrase(phrase));
  if (stopPhrase) {
    void processContinuousPhrase(stopPhrase, continuousEpoch); return;
  }
  const epoch = continuousEpoch;
  for (const phrase of phrases) {
    continuousQueue = continuousQueue.catch(() => {}).then(() => processContinuousPhrase(phrase, epoch));
  }
}

function continuousReadinessMessage() {
  if (!api.token) return "La cuenta de Visión no está conectada. Inicia sesión desde la página principal.";
  if (!commands.length) return "La sesión está conectada, pero falta cargar el catálogo API.";
  if (!ws.isOpen) return "La sesión está conectada, pero WSS no está autorizado.";
  if (!$("#physical-ready").checked) return "Confirma que el carrito está encendido y despejado.";
  if ($("#local-mode").checked) return "Desactiva Simulación local para enviar movimientos.";
  return "La sesión y WSS siguen conectados. El control quedó desarmado; pulsa Habilitar envío y después Grabar.";
}

function startContinuousListening() {
  if (continuousActive) return;
  if (!$("#local-mode").checked && !controller.armed) {
    $("#continuous-transcript").textContent = continuousReadinessMessage(); return;
  }
  if (!$("#local-mode").checked && !ai.baseUrl) {
    $("#continuous-transcript").textContent = "Falta publicar y configurar la URL HTTPS del servicio de IA. En modo local puedes probar el reconocimiento."; return;
  }
  try {
    continuousListener.start(); continuousActive = true; continuousEpoch += 1;
    setContinuousUi(true);
    $("#continuous-transcript").textContent = "Escucha activa. Di “Ali” y una sola instrucción por vez; di “Ali, detener” o pulsa DETENER para parar.";
    if (EMBEDDED_IN_VISION) window.parent.postMessage({ type: "voice-state", state: "listening", message: "Escucha de voz activa" }, location.origin);
    updateSafety();
  } catch (error) { $("#continuous-transcript").textContent = error.message; log(error.message, "error"); }
}

function finishContinuousListening() {
  if (!continuousActive) return;
  const armed = controller.armed;
  stopContinuousUi("Escucha finalizada.");
  failCurrentProposal("Escucha finalizada; propuesta cancelada.");
  if (armed) void controller.disarm("Finalizar escucha · DETENER prioritario", { sendStop: true });
}

continuousListener.addEventListener("transcript", (event) => queueContinuousPhrase(event.detail.transcript));
continuousListener.addEventListener("interim", (event) => {
  if (continuousActive) $("#continuous-transcript").textContent = `Escuchando: “${event.detail.transcript}”`;
});
continuousListener.addEventListener("error", (event) => {
  if (event.detail.recoverable) return;
  const reason = event.detail.code === "not-allowed" ? "El navegador bloqueó el micrófono. Autoriza el permiso y vuelve a iniciar." : `La escucha terminó: ${event.detail.code}.`;
  stopContinuousUi(reason);
  if (controller.armed) void controller.disarm(reason, { sendStop: true });
});
continuousListener.addEventListener("start", () => { if (continuousActive) $("#recording-state").textContent = "Escucha continua activa"; });
continuousListener.addEventListener("stop", () => { if (!continuousActive) $("#recording-state").textContent = "Micrófono apagado"; });

$("#text-test-button").addEventListener("click", () => {
  if (!$("#local-mode").checked) { $("#voice-status").textContent = "La prueba de texto solo funciona en modo local."; return; }
  const phrase = $("#text-command").value.trim(); const normalized = phrase.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (!phrase || /\b(no|nunca|jamas)\b/.test(normalized)) { $("#voice-status").textContent = "Frase vacía o con negación; no se creó una propuesta."; clearProposalView($("#voice-status").textContent); return; }
  const matches = LOCAL_PHRASES.filter(([pattern]) => pattern.test(phrase));
  if (matches.length !== 1) { $("#voice-status").textContent = matches.length ? "Frase con más de una acción; prueba una instrucción a la vez." : "No reconocí la frase. Usa una instrucción simple de la guía."; clearProposalView($("#voice-status").textContent); return; }
  const code = matches[0][1]; localTextProposal = { codigo: code, commandName: code, transcripcion: phrase, duracion_ms: 500, local: true };
  clearProposalView(); localTextProposal = { codigo: code, commandName: code, transcripcion: phrase, duracion_ms: 500, local: true };
  showProposal(localTextProposal, null, true); $("#voice-status").textContent = "Prueba de texto local reconocida. No consulta la IA.";
});

$("#arm-button").addEventListener("click", () => {
  if (controller.armed) { void controller.disarm("Deshabilitado desde el botón", { sendStop: true }); $("#voice-status").textContent = "Envío deshabilitado."; return; }
  try { controller.arm(); $("#voice-status").textContent = "Envío habilitado. En grabación normal confirma cada propuesta; en escucha continua se envían las órdenes reconocidas."; log("Control por voz armado.", "safety"); }
  catch (error) { $("#proposal-status").textContent = error.message; }
  updateSafety();
});

$("#confirm-button").addEventListener("click", async () => {
  try {
    if (localTextProposal) {
      const command = localTextProposal.commandName; clearProposalView("Prueba local confirmada. No se envió REST ni WSS.");
      $("#transcript").textContent = "Prueba de frase local completada."; $("#proposal-command").textContent = command; $("#proposal-duration").textContent = "500 ms · simulado";
      log(`Prueba local de texto: ${command}. No se envió ningún comando.`, "local"); return;
    }
    const selectedProposal = controller.proposal;
    const outputState = selectedProposal ? outputStateFor(selectedProposal) : undefined;
    const result = await controller.confirm({ localMode: $("#local-mode").checked, outputState });
    if (result?.status) { $("#proposal-badge").textContent = "Aceptada por REST"; $("#rest-status").textContent = `HTTP ${result.status} aceptado`; }
    else if (result?.local) $("#proposal-badge").textContent = "Simulada en local";
  } catch (error) {
    $("#rest-status").textContent = error.message; $("#voice-status").textContent = error.message;
    log(`No se pudo confirmar la propuesta: ${error.message}`, "error");
    if (controller.armed) await controller.disarm("Error REST · salida desarmada", { sendStop: true });
    clearProposalView(error.message);
  }
  updateSafety();
});

$("#reject-button").addEventListener("click", () => {
  controller.cancelProposal("Propuesta cancelada por el usuario; no se envió movimiento."); localTextProposal = null;
  $("#proposal-command").textContent = "—"; $("#proposal-duration").textContent = "—"; $("#proposal-json").textContent = "Sin propuesta"; $("#proposal-badge").textContent = "Cancelada";
  $("#proposal-status").textContent = "Propuesta cancelada; puedes grabar otra instrucción."; updateSafety();
});

$("#stop-button").addEventListener("click", async () => {
  if (continuousActive) stopContinuousUi("DETENER pulsado; escucha finalizada.");
  failCurrentProposal("DETENER prioritario: propuesta cancelada.");
  if (audio.recording) audio.cancel();
  $("#proposal-status").textContent = "DETENER se envía directamente por REST; no pasa por la IA.";
  try { await controller.stopDirect("Botón DETENER"); }
  catch (error) { $("#rest-status").textContent = error.message; $("#proposal-status").textContent = `No se confirmó DETENER: ${error.message}`; }
  updateSafety();
});

$("#local-mode").addEventListener("change", () => {
  if (continuousActive) stopContinuousUi("Cambió el modo de control; escucha finalizada.");
  if ($("#local-mode").checked) {
    failCurrentProposal("Cambiaste a modo local; la propuesta anterior se descartó.");
    if (controller.armed) void controller.disarm("Modo local activado", { sendStop: true });
  }
  updateSafety();
});
$("#physical-ready").addEventListener("change", () => { if (!$("#physical-ready").checked && controller.armed) void controller.disarm("Confirmación de carrito retirada", { sendStop: true }); updateSafety(); });
$("#vehicle-id").addEventListener("change", () => {
  const id = vehicleId(); if (!Number.isInteger(id) || id < 1) { $("#vehicle-id").value = String(CONFIG.defaultVehicleId); return; }
  if (controller.armed) void controller.disarm("Cambio de vehículo", { sendStop: true });
  failCurrentProposal("Cambió la unidad; la propuesta anterior se descartó.");
  commands = []; renderCommands();
  if (api.token) { ws.connect(id, api.token); void api.commands(id).then(({ data }) => { if (!Array.isArray(data)) throw new Error("Catálogo inválido"); commands = data; renderCommands(); updateSafety(); }).catch((error) => log(error.message, "error")); }
  updateSafety();
});

$("#clear-log").addEventListener("click", () => $("#event-log").replaceChildren());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (continuousActive) stopContinuousUi("La pestaña quedó oculta; escucha finalizada.");
    failCurrentProposal("Pestaña oculta; propuesta cancelada.");
    if (audio.recording) audio.cancel();
    if (controller.armed) void controller.disarm("Pestaña oculta · desarme por seguridad", { sendStop: true });
  }
});
window.addEventListener("pagehide", () => {
  if (continuousActive) stopContinuousUi("Página cerrada; escucha finalizada.");
  failCurrentProposal("Página cerrada."); if (audio.recording) audio.cancel();
  if (controller.armed) void controller.disarm("Página cerrada", { sendStop: true });
  ws.disconnect("Página cerrada");
});

$("#vehicle-id").value = String(CONFIG.defaultVehicleId); renderCommands(); updateSafety();
service("ai", "checking", "Comprobando servicio auxiliar…"); service("api", "checking", "Comprobando AWS…");
void checkServices();
