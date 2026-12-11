import { CONFIG } from "../config.js?v=6";
import { ApiClient } from "./api-client.js?v=3";
import { Camera } from "./camera.js";
import { HandTracker } from "./hand-tracker.js";
import {
  GestureEngine,
  GESTURE_KEYS,
  COMMAND_NAMES_BY_GESTURE,
  suggestCommandId,
  findStopCommand,
  gestureBindingsForCommand,
  outputStateForGesture,
} from "./gesture-engine.js?v=3";
import { PhoneSensors, checkMotionSupport } from "./phone-sensors.js?v=2";
import {
  MotionSensorEngine,
  MOTION_KEYS,
  SENSOR_COMMAND_KEYS,
  COMMAND_NAMES_BY_MOTION,
  suggestMotionCommandId,
  motionBindingsForCommand,
  outputStateForMotionKey,
} from "./motion-sensor-engine.js?v=6";
import { updateSensorVisualizer } from "./sensor-visualizer.js?v=3";
import { WsClient } from "./ws-client.js?v=4";
import { CommandController } from "./command-controller.js?v=5";
import { createExcavatorTwin } from "./excavator-twin.js?v=1";
import { $, log, service, bindTabs, checkBrowser } from "./ui.js?v=4";

const api = new ApiClient();
const ws = new WsClient();
const embeddedControl = new URLSearchParams(location.search).get("embed") === "1";
let embeddedContextRevision = 0;
let embeddedContextActive = false;
if (embeddedControl) document.documentElement.classList.add("embed-mode");
const camera = new Camera($("#camera-video"));
const sensors = new PhoneSensors({
  lossMs: CONFIG.sensorLossMs,
  startupGraceMs: CONFIG.sensorStartupGraceMs,
});
const gestureEngine = new GestureEngine({
  handednessMinimum: CONFIG.handednessMinimum,
  fingerExtensionAngle: CONFIG.fingerExtensionAngleDegrees,
  pinchThreshold: CONFIG.pinchRatioThreshold,
});
const motionEngine = new MotionSensorEngine();

let activeSource = "sensors";
let vehicle = null;
let commands = [];
let voiceArmed = false;
let voiceDisarming = false;
let voiceListening = false;
let voiceSourceReady = false;
let tracker = null;
let cameraStarting = false;
let sensorsStarting = false;
let lastFrame = null;
let lastSensorSample = null;
let lastSensorFrame = null;
let mappingSelects = new Map();
let reconnectTimer = 0;
let reconnectAttempts = 0;
let stopped = false;
let suppressWsReconnect = false;
let lastHandSides = "Sin manos";
let apiError = false;
let wssError = false;
let restSending = false;
let healthReportsRds = false;
let excavatorTwin = null;
let lastTwinCommand = "";
let joystickArmed = false;
let joystickPending = false;
let joystickQueue = Promise.resolve();
let joystickHeldCommand = null;
let previousLocalMode = true;
const sensorAuxStates = { ACTIVAR_SONIDO: false, ENCENDER_LED: false };

function sendVoiceMessage(message) {
  const frame = $("#voice-frame");
  if (frame?.contentWindow) frame.contentWindow.postMessage(message, location.origin);
}

function syncVoiceContext() {
  sendVoiceMessage({
    type: "vision-context",
    token: api.token,
    account: $("#account-label").textContent,
    vehicleId: Number($("#vehicle-id").value) || CONFIG.defaultVehicleId,
    voiceReady: voiceSourceReady,
  });
}

window.addEventListener("message", async (event) => {
  if (!embeddedControl || event.origin !== location.origin || event.source !== parent
    || event.data?.type !== "control-iot-context") return;
  const revision = ++embeddedContextRevision;
  const token = typeof event.data.token === "string" && event.data.token ? event.data.token : null;
  const vehicleId = Number(event.data.vehicleId);
  const validVehicle = Number.isInteger(vehicleId) && vehicleId > 0;
  const nextVehicleId = validVehicle ? vehicleId : 0;
  const oldVehicleId = Number($("#vehicle-id").value) || 0;
  const contextChanged = api.token !== token || oldVehicleId !== nextVehicleId;
  const nextActive = event.data.active === true;
  const selectRequestedPanel = () => {
    const requested = ["sensors", "camera", "voice"].includes(event.data.panel) ? event.data.panel : null;
    const tab = requested && document.querySelector(`.view-tab[data-panel="${requested}"]`);
    if (nextActive && tab && !tab.classList.contains("is-active")) tab.click();
  };

  if (!contextChanged && embeddedContextActive === nextActive) {
    selectRequestedPanel();
    return;
  }
  embeddedContextActive = nextActive;
  if (!nextActive) {
    await stopJoystick("Saliste de la sección Visión");
    await cameraController.stop("Saliste de la sección Visión");
    await sensorController.stop("Saliste de la sección Visión");
    sendVoiceMessage({ type: "vision-disarm-voice", reason: "Saliste de la sección Visión." });
    if (camera.active || tracker) await stopCamera();
    if (sensors.active) await stopSensors("Saliste de la sección Visión");
  }
  if (!contextChanged) {
    selectRequestedPanel();
    return;
  }
  await stopJoystick("Cambio de sesión o vehículo principal");
  await cameraController.stop("Cambio de sesión o vehículo principal");
  await sensorController.stop("Cambio de sesión o vehículo principal");
  sendVoiceMessage({ type: "vision-disarm-voice", reason: "Cambió la sesión principal de Control." });
  if (camera.active || tracker) await stopCamera();
  if (sensors.active) await stopSensors("Cambio de sesión o vehículo principal");
  if (revision !== embeddedContextRevision) return;
  ws.disconnect("Cambio de sesión principal", true);
  api.token = token;
  $("#vehicle-id").value = String(nextVehicleId || 1);
  $("#account-label").textContent = token ? (String(event.data.account || "Cuenta").slice(0, 120)) : "Sin sesión";
  vehicle = null;
  commands = [];
  renderMapping();

  if (token && validVehicle) {
    try {
      await loadVehicleAndCommands();
      if (revision !== embeddedContextRevision) return;
      ws.connect(nextVehicleId, token);
      log(`Sesión de Control compartida para el vehículo ${nextVehicleId}; se conserva el mismo usuario.`, "safety");
    } catch (error) {
      if (revision !== embeddedContextRevision) return;
      log(`No se pudo cargar el vehículo compartido desde Control: ${error.message}`, "error");
    }
  } else {
    service("wss", "offline", "Inicia sesión desde Control para conectar WSS");
    try { await loadCommandCatalog(); } catch { /* Sin sesión solo queda el catálogo público disponible. */ }
  }
  syncVoiceContext();
  updateSafety(token ? "La sesión y la unidad provienen de Control." : "Inicia sesión en Control para habilitar el envío.");
  selectRequestedPanel();
});

$("#voice-frame").addEventListener("load", () => {
  syncVoiceContext(); sendVoiceMessage({ type: "vision-voice-ready", ready: voiceSourceReady });
});
window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== $("#voice-frame").contentWindow) return;
  if (event.data?.type === "voice-height" && Number.isFinite(event.data.height)) {
    $("#voice-frame").style.height = `${Math.min(5000, Math.max(1, Math.ceil(event.data.height)))}px`;
  }
  if (event.data?.type === "voice-state") {
    voiceArmed = event.data.state !== "disarmed";
    voiceDisarming = event.data.state === "disarming";
    voiceListening = event.data.state === "listening";
    if (voiceArmed && activeController().armed) void activeController().stop("Cambio a control por voz");
    if (voiceArmed && joystickArmed) void stopJoystick("Cambio a control por voz");
    updateSafety(event.data.message ?? "");
  }
  if (event.data?.type === "voice-activity" && typeof event.data.message === "string") {
    const list = $("#voice-activity-log");
    if (list) {
      const row = document.createElement("li"); const time = document.createElement("time"); const text = document.createElement("span");
      const timestamp = Number(event.data.timestamp) || Date.now();
      time.dateTime = new Date(timestamp).toISOString();
      time.textContent = new Intl.DateTimeFormat("es-MX", { timeStyle: "medium" }).format(new Date(timestamp));
      text.textContent = `[${String(event.data.kind || "info").toUpperCase()}] ${event.data.message}`;
      row.append(time, text); list.prepend(row);
      while (list.children.length > 30) list.lastElementChild.remove();
    }
  }
});

const verifiedGestures = new Set();
const verifiedMotions = new Set();
const gestureStatusElements = new Map();
let localCandidate = null;
let localCandidateSince = 0;
let stopVerifiedLocally = false;
let sensorLocalCandidate = null;
let sensorLocalCandidateSince = 0;
let stopMotionVerifiedLocally = false;

const sensorVisualElements = {
  stage: $("#sensor-stage"),
  tiltDot: $("#sensor-tilt-dot"),
  yawNeedle: $("#sensor-yaw-needle"),
  accelFill: $("#sensor-accel-fill"),
  orientationReadout: $("#sensor-orientation-readout"),
  accelReadout: $("#sensor-accel-readout"),
  sensorLabel: $("#sensor-label"),
};

const getMapping = (key) => mappingSelects.get(key)?.value ?? "";
const activeKeys = () => (activeSource === "sensors" ? SENSOR_COMMAND_KEYS : GESTURE_KEYS);
const activeCommandNamesMap = () => (activeSource === "sensors" ? COMMAND_NAMES_BY_MOTION : COMMAND_NAMES_BY_GESTURE);
const activeVerifiedSet = () => (activeSource === "sensors" ? verifiedMotions : verifiedGestures);
const activeEngine = () => (activeSource === "sensors" ? motionEngine : gestureEngine);
const isStopVerified = () => (activeSource === "sensors" ? stopMotionVerifiedLocally : stopVerifiedLocally);

const verifiedCommandCount = () => new Set([
  ...[...activeVerifiedSet()].flatMap((key) => activeCommandNamesMap()[key]?.names ?? []),
  ...(isStopVerified() ? ["DETENER"] : []),
]).size;

const physicalConfirmed = () => $("#physical-disconnected").checked;
const commandAdapter = api.createCommandAdapter(() => vehicle?.id_vehiculo ?? CONFIG.defaultVehicleId);

const readyForCamera = ({ stop = false } = {}) => (stop
  ? Boolean(api.token && vehicle)
  : Boolean(api.token && vehicle && ws.isOpen && camera.active && !$("#local-mode").checked && physicalConfirmed() && commands.length));

const readyForSensors = ({ stop = false } = {}) => (stop
  ? Boolean(api.token && vehicle)
  : Boolean(api.token && vehicle && ws.isOpen && sensors.active && lastSensorSample?.sensorHealthy && !$("#local-mode").checked && physicalConfirmed() && commands.length));

const cameraController = new CommandController({
  commandAdapter,
  getCommandId: getMapping,
  getCommandState: outputStateForGesture,
  getStopCommandId: () => $("#stop-command").value,
  getReady: readyForCamera,
  stopOnConflict: true,
  stopOnNeutral: true,
  neutralStableMs: CONFIG.neutralStopStableMs,
});

const sensorController = new CommandController({
  commandAdapter,
  getCommandId: getMapping,
  getCommandState: outputStateForMotionKey,
  getStopCommandId: () => $("#stop-command").value,
  getReady: readyForSensors,
  stableMs: CONFIG.sensorStableMs,
  lossMs: CONFIG.sensorLossMs,
  cooldownMs: CONFIG.sensorCooldownMs,
  disarmOnTrackingLoss: false,
  stopOnConflict: true,
  stopOnNeutral: true,
  neutralStableMs: CONFIG.neutralStopStableMs,
});

const activeController = () => (activeSource === "sensors" ? sensorController : cameraController);

const joystickMovementNames = ["AVANZAR", "RETROCEDER", "GIRAR_IZQUIERDA", "GIRAR_DERECHA", "SUBIR_PALA", "BAJAR_PALA", "PALA_IZQUIERDA", "PALA_DERECHA"];
const commandByName = (name) => commands.find((item) => String(item.nombre ?? "").trim().toUpperCase() === name);
function animateTwin(name) {
  lastTwinCommand = String(name ?? "").trim().toUpperCase();
  excavatorTwin?.command(lastTwinCommand);
}

function updateJoystickUi(message = null) {
  const arm = $("#joystick-arm"); const stop = $("#joystick-stop");
  if (!arm || !stop) return;
  arm.disabled = joystickPending;
  arm.textContent = joystickArmed ? "Joystick habilitado" : "Habilitar joystick";
  stop.disabled = !joystickArmed || joystickPending;
  for (const button of document.querySelectorAll("[data-joystick-command]")) button.disabled = !joystickArmed || joystickPending;
  $("#twin-mode").textContent = $("#local-mode").checked ? "DEMO · LOCAL" : "CONECTADO · WSS";
  if (message) $("#joystick-status").textContent = message;
}

function joystickRealReady() {
  return Boolean(api.token && vehicle && ws.isOpen && !$("#local-mode").checked && physicalConfirmed()
    && commandByName("DETENER") && joystickMovementNames.every((name) => commandByName(name)));
}

async function armJoystick() {
  if (joystickArmed) return;
  if (voiceArmed || voiceDisarming) throw new Error("Desarma primero Voz IA para mantener una sola fuente de control.");
  if (!$("#local-mode").checked && !joystickRealReady()) {
    throw new Error("Para conectar el joystick: inicia sesión, conecta WSS, carga el catálogo y confirma hardware desconectado. En DEMO local no se envían órdenes.");
  }
  joystickPending = true; updateJoystickUi("Preparando el joystick y desarmando las otras fuentes…");
  try {
    if (sensorController.armed) await sensorController.stop("Cambio a joystick");
    if (cameraController.armed) await cameraController.stop("Cambio a joystick");
    joystickArmed = true;
    updateJoystickUi($("#local-mode").checked
      ? "Joystick DEMO activo · los mandos solo animan el gemelo 3D."
      : "Joystick activo · cada movimiento usa REST y su confirmación llega por WSS.");
    log(`Joystick ${$("#local-mode").checked ? "DEMO local" : "conectado"} habilitado.`, "safety");
  } finally { joystickPending = false; updateJoystickUi(); }
}

function queueJoystickRequest(name) {
  joystickQueue = joystickQueue.catch(() => {}).then(async () => {
    if ($("#local-mode").checked) { animateTwin(name); return; }
    const command = commandByName(name);
    if (!command || !joystickRealReady()) throw new Error(`No se puede enviar ${name}: revisa sesión, WSS y catálogo.`);
    const controller = new AbortController();
    $("#requested-command").textContent = `${command.nombre} · código ${command.codigo}`;
    $("#request-status").textContent = "Enviando…";
    const result = await commandAdapter.send(command.id_comando, controller.signal);
    $("#request-status").textContent = `HTTP ${result.status} · ${command.nombre}`;
    log(`REST HTTP ${result.status} aceptado para ${command.nombre}; esperando evento WSS.`, "rest");
  }).catch((error) => {
    $("#joystick-status").textContent = error.message;
    log(`Joystick: ${error.message}`, "error");
  });
  return joystickQueue;
}

async function stopJoystick(reason = "Joystick detenido", { sendStop = true, forceNetwork = false } = {}) {
  const wasArmed = joystickArmed;
  joystickArmed = false; joystickHeldCommand = null;
  const networkStop = !$("#local-mode").checked || forceNetwork;
  joystickPending = wasArmed && sendStop && networkStop;
  updateJoystickUi(reason);
  if (wasArmed && sendStop && networkStop && api.token && vehicle && ws.isOpen) {
    const stop = commandByName("DETENER");
    if (stop) {
      joystickQueue = joystickQueue.catch(() => {}).then(async () => {
        const result = await commandAdapter.send(stop.id_comando, new AbortController().signal);
        $("#requested-command").textContent = `${stop.nombre} · código ${stop.codigo}`;
        $("#request-status").textContent = `HTTP ${result.status} · DETENER`;
        log(`REST HTTP ${result.status} aceptado para DETENER (${reason}); la ejecución física no queda confirmada.`, "stop");
      }).catch((error) => log(`No se confirmó DETENER del joystick: ${error.message}`, "error"));
      await joystickQueue;
    }
  } else if (wasArmed && !networkStop) animateTwin("DETENER");
  joystickPending = false; updateJoystickUi(reason);
  if (!$("#panel-voice").hidden) {
    voiceSourceReady = !joystickArmed && !cameraController.armed && !sensorController.armed && !camera.active && !sensors.active && !tracker;
    sendVoiceMessage({ type: "vision-voice-ready", ready: voiceSourceReady });
  }
}

function handleJoystickPress(button) {
  if (!joystickArmed || joystickPending) return;
  const name = button.dataset.joystickCommand;
  if (name === "DETENER") { void stopJoystick("DETENER pulsado"); return; }
  if (joystickHeldCommand === name) return;
  joystickHeldCommand = name;
  animateTwin(name);
  if (!$("#local-mode").checked) void queueJoystickRequest(name);
  else $("#joystick-status").textContent = `${name} · DEMO local, sin envío a la API.`;
}

function releaseJoystick() {
  if (!joystickHeldCommand) return;
  joystickHeldCommand = null;
  if (!joystickArmed) return;
  animateTwin("DETENER");
  if (!$("#local-mode").checked) void queueJoystickRequest("DETENER");
  else $("#joystick-status").textContent = "DEMO local · listo para otra orden.";
}

function updateVerificationDisplay() {
  if (activeSource === "sensors") {
    $("#sensor-verification").textContent = `${verifiedMotions.size} / 11 acciones verificadas · DETENER ${stopMotionVerifiedLocally ? "verificado" : "pendiente"}`;
  } else {
    $("#gesture-verification").textContent = `${verifiedCommandCount()} / 12 comandos API verificados · DETENER ${stopVerifiedLocally ? "verificado" : "pendiente"}`;
  }

  const verifiedNames = new Set([...activeVerifiedSet()].flatMap((key) => activeCommandNamesMap()[key]?.names ?? []));
  if (isStopVerified()) verifiedNames.add("DETENER");
  const expectedNames = commands.length
    ? [...new Set(commands.map((command) => String(command.nombre ?? "").trim().toUpperCase()).filter(Boolean))]
    : [...new Set([...Object.values(activeCommandNamesMap()).flatMap((entry) => entry.names), "DETENER"])];
  const commandByName = new Map(commands.map((command) => [String(command.nombre ?? "").trim().toUpperCase(), command.nombre]));
  const pending = expectedNames.filter((name) => !verifiedNames.has(name));
  const count = $("#verification-pending-count");
  const list = $("#verification-remaining-list");
  count.dataset.complete = String(pending.length === 0);
  count.textContent = pending.length ? `Faltan ${pending.length} de ${expectedNames.length}` : "Todo verificado";
  count.setAttribute("aria-label", pending.length ? `${pending.length} acciones pendientes de verificar` : "Todas las acciones verificadas");
  list.replaceChildren();
  if (pending.length) {
    for (const name of pending) {
      const item = document.createElement("li");
      item.textContent = commandByName.get(name) ?? name;
      list.append(item);
    }
  } else {
    const item = document.createElement("li");
    item.textContent = "Los 12 comandos ya están verificados en modo local.";
    list.append(item);
  }
}

function updateGestureFeedback(frame) {
  const feedback = $("#gesture-test-feedback");
  if (!$("#local-mode").checked) { feedback.textContent = "Activa Modo local para probar los gestos sin enviar órdenes."; return; }
  if (frame?.bothFists) { feedback.textContent = "DETENER reconocido · ambos puños cerrados."; return; }
  if (!frame?.hands?.length) {
    feedback.textContent = "No veo las manos. Acércalas a la cámara y asegúrate de que aparezcan completas.";
    return;
  }
  if (frame.conflict) { feedback.textContent = "Veo dos gestos activos a la vez. Haz uno y deja la otra mano neutral."; return; }
  if (!frame.handednessCertain) { feedback.textContent = "No distingo bien qué mano es izquierda o derecha. Separa las manos y muéstralas de frente."; return; }
  if (frame.key) {
    feedback.textContent = verifiedGestures.has(frame.key)
      ? `Reconocido: ${gestureEngine.label(frame.key)} · ya quedó verificado.`
      : `Detecto: ${gestureEngine.label(frame.key)} · mantén esa pose estable un momento.`;
    return;
  }
  const detected = frame.hands.map((hand) => `${hand.side === "left" ? "Izquierda" : "Derecha"}: ${hand.key ? gestureEngine.label(hand.key) : "neutral"}`).join(" · ");
  feedback.textContent = `Veo ${frame.hands.length === 1 ? "una mano" : "ambas manos"}, pero su pose no coincide con un gesto de la tabla. ${detected}.`;
}

function updateSensorFeedback(frame) {
  const feedback = $("#sensor-test-feedback");
  if (!$("#local-mode").checked) { feedback.textContent = "Modo local desactivado · el envío REST está sujeto a control armado."; return; }
  if (!sensors.active) { feedback.textContent = "Inicia los sensores en un teléfono real (HTTPS o localhost) para calibrar y probar movimientos."; return; }
  if (!frame?.sensorHealthy) { feedback.textContent = "Esperando orientación β/γ del teléfono. La aceleración es una lectura adicional."; return; }
  if (!motionEngine.calibration) { feedback.textContent = "Sostén el teléfono en postura cómoda y pulsa “Calibrar postura neutra”."; return; }
  if (frame.conflict) { feedback.textContent = `${frame.reason}. Regresa a postura neutra sin combinar ejes.`; return; }
  if (frame.key) {
    feedback.textContent = verifiedMotions.has(frame.key)
      ? `Reconocido: ${motionEngine.label(frame.key)} · verificado en local.`
      : `Detectado: ${motionEngine.label(frame.key)} · mantén estable un instante para verificar.`;
    return;
  }
  feedback.textContent = verifiedMotions.size > 0 && !stopMotionVerifiedLocally
    ? "Posición neutral detectada · mantén un instante para verificar DETENER al regresar."
    : "Posición neutral (DETENER). Inclina poco al frente o a los lados para el carrito; inclina más para la pala o la cabina.";
}

function apiErrorSummary(error) {
  const detail = String(error?.message ?? error ?? "Error de conexión con la API");
  if (!detail.includes("El navegador no pudo completar")) return { short: detail.slice(0, 58), detail };
  return {
    short: "CORS/red · permite este dominio en AWS",
    detail: `${detail}\n\nOrigen de esta web: ${location.origin}\nAgrega exactamente ese origen a CORS_ORIGINS del backend AWS y reinicia el servicio API.`,
  };
}

const assignedCommandIds = () => [...activeKeys().map(getMapping), $("#stop-command").value];

const requiredCommandTotal = () => 12;
const requiredVerificationTotal = () => (activeSource === "sensors" ? 11 : 12);

const hasValidCommandAssignments = () => {
  const assigned = assignedCommandIds();
  if (activeSource === "sensors") {
    return assigned.every(Boolean) && new Set(assigned).size === 12;
  }
  const duplicateIds = [...new Set(assigned)].filter((id) => assigned.filter((value) => value === id).length > 1);
  const validToggleDuplicates = duplicateIds.every((id) => ["ACTIVAR_SONIDO", "ENCENDER_LED"].includes(
    String(commands.find((item) => String(item.id_comando) === id)?.nombre ?? "").toUpperCase()));
  return assigned.every(Boolean) && new Set(assigned).size === 12 && validToggleDuplicates;
};

const armReady = () => {
  const isSensors = activeSource === "sensors";
  const isReady = isSensors ? readyForSensors() : readyForCamera();
  const calibrated = isSensors ? Boolean(motionEngine.calibration) : Boolean(gestureEngine.calibration);
  const localVerifiedOk = isSensors
    ? verifiedMotions.size === 11 && stopMotionVerifiedLocally
    : verifiedCommandCount() === 12 && stopVerifiedLocally;
  return isReady && calibrated && Boolean($("#stop-command").value)
    && localVerifiedOk && activeKeys().every(getMapping)
    && hasValidCommandAssignments();
};

function armBlockReason() {
  if (voiceDisarming) return "Esperando DETENER de Voz IA";
  if (voiceArmed) return "Desarma Voz IA antes de activar esta fuente";
  if (!api.token) return "Inicia sesión para enviar";
  if (!vehicle || !commands.length) return "Carga el catálogo API";
  if (!ws.isOpen) return "Esperando conexión WSS";
  if (activeSource === "sensors") {
    if (!sensors.active || !lastSensorSample?.sensorHealthy) return "Inicia sensores en teléfono";
  } else if (!camera.active) {
    return "Inicia la cámara";
  }
  if ($("#local-mode").checked) return "Desactiva Modo local";
  if (!physicalConfirmed()) return "Confirma hardware desconectado";
  if (activeSource === "sensors" && !motionEngine.calibration) return "Calibra postura neutra";
  if (activeSource === "camera" && !gestureEngine.calibration) return "Calibra ambas manos";
  if (!isStopVerified()) return activeSource === "sensors" ? "Verifica retorno neutral" : "Verifica DETENER en local";
  const doneCount = activeSource === "sensors" ? verifiedMotions.size : verifiedCommandCount();
  if (doneCount < requiredVerificationTotal()) return `Verifica movimientos: ${doneCount}/${requiredVerificationTotal()}`;
  if (activeKeys().some((key) => !getMapping(key)) || !$("#stop-command").value) return "Revisa el mapa de comandos";
  if (!hasValidCommandAssignments()) return `Asigna los ${requiredCommandTotal()} comandos del catálogo`;
  return "ARMAR CONTROL";
}

function updateSafety(message = null) {
  const ctrl = activeController();
  const state = restSending ? "ENVIANDO" : apiError || wssError ? "ERROR" : voiceDisarming ? "VOZ IA · DETENIENDO" : voiceListening ? "VOZ IA · ESCUCHANDO" : voiceArmed ? "VOZ IA ARMADA" : ctrl.armed ? "ARMADO" : $("#local-mode").checked ? "LOCAL" : "DESARMADO";
  $("#control-state").textContent = state;
  $("#control-state").dataset.state = state.toLowerCase();
  $("#camera-mode-badge").textContent = activeSource === "camera" ? state : "INACTIVA · SOLO UNA FUENTE";
  $("#sensor-mode-badge").textContent = activeSource === "sensors" ? state : "INACTIVOS · SOLO UNA FUENTE";
  $("#arm-button").disabled = voiceArmed || ctrl.armed || !armReady();
  $("#arm-button").textContent = ctrl.armed ? "CONTROL ARMADO" : armBlockReason();
  $("#stop-button").disabled = !ctrl.armed;
  renderSensorExtraControls();
  updateJoystickUi();
  if (message) $("#safety-status").textContent = message;
}

function setCalibrationStatus(message, state = "pending") {
  const status = $("#calibration-status");
  status.dataset.state = state;
  status.lastChild.textContent = message;
}

function syncCalibrationBannerForSource() {
  if (activeSource === "sensors") {
    setCalibrationStatus(
      motionEngine.calibration
        ? "Calibrada · postura neutra de sensores lista. Prueba inclinaciones y rotaciones en modo local."
        : "Calibración pendiente · inicia sensores, sostén el teléfono neutro y pulsa “Calibrar postura neutra”.",
      motionEngine.calibration ? "ready" : "pending",
    );
  } else {
    setCalibrationStatus(
      gestureEngine.calibration
        ? "Calibrada · mano izquierda y mano derecha identificadas. Ya puedes probar los gestos."
        : "Calibración pendiente · inicia la cámara, muestra ambas manos y pulsa “Calibrar ambas manos”.",
      gestureEngine.calibration ? "ready" : "pending",
    );
  }
}

function renderMapping() {
  const grid = $("#mapping-grid"); grid.replaceChildren(); mappingSelects.clear(); gestureStatusElements.clear();
  const stopSelect = $("#stop-command"); stopSelect.replaceChildren(new Option("Sin catálogo", "")); stopSelect.disabled = true;
  const sourceLabel = activeSource === "sensors" ? "Sensores del teléfono" : "Cámara CV";
  $("#mapping-title").textContent = `${sourceLabel} → comandos del catálogo`;
  if (!commands.length) {
    $("#catalog-status").textContent = "Conecta tu cuenta para cargar los 12 comandos API y asignarlos. La prueba local funciona sin iniciar sesión.";
    const note = document.createElement("p"); note.className = "subtle-message"; note.textContent = "Pulsa “Conectar cuenta” para cargar el catálogo real y habilitar las asignaciones."; grid.replaceChildren(note);
    return;
  }
  const keys = activeKeys();
  const verifiedSet = activeVerifiedSet();
  const suggestFn = activeSource === "sensors" ? suggestMotionCommandId : suggestCommandId;
  const labelFn = (key) => activeEngine().label(key);
  const choices = commands.map((c) => ({ id: String(c.id_comando), name: `${c.nombre} · código ${c.codigo}` }));

  for (const key of keys) {
    const card = document.createElement("article"); card.className = "mapping-card";
    const title = document.createElement("strong"); title.textContent = labelFn(key);
    const status = document.createElement("small"); status.className = "gesture-map-status";
    status.textContent = verifiedSet.has(key) ? "Verificado en modo local" : "Pendiente de prueba local (asignación disponible)";
    const label = document.createElement("label"); label.textContent = "Comando de API";
    const select = document.createElement("select"); select.setAttribute("aria-label", `Comando para ${labelFn(key)}`);
    select.add(new Option("Sin asignar", ""));
    for (const choice of choices) select.add(new Option(choice.name, choice.id));
    select.value = String(suggestFn(key, commands) ?? "");
    mappingSelects.set(key, select);
    gestureStatusElements.set(key, status);
    select.addEventListener("change", () => { refreshMappingOptions(); updateSafety(); });
    label.append(select); card.append(title, status, label); grid.append(card);
  }

  stopSelect.replaceChildren(new Option("Selecciona DETENER del catálogo", ""));
  for (const choice of choices) stopSelect.add(new Option(choice.name, choice.id));
  stopSelect.value = String(findStopCommand(commands)?.id_comando ?? ""); stopSelect.disabled = false;
  refreshMappingOptions();
  $("#stop-verification").textContent = isStopVerified()
    ? "DETENER verificado localmente"
    : activeSource === "sensors"
      ? "Regresa a posición neutral tras un movimiento en modo local para verificar DETENER"
      : "Prueba ambos puños en modo local antes de asignar DETENER";
  $("#catalog-status").textContent = activeSource === "sensors"
    ? `Catálogo real (${sourceLabel}): ${commands.length} comandos · 11 acciones y DETENER asignados.`
    : `Catálogo real (${sourceLabel}): ${commands.length} comandos. Encender y apagar sonido o LED comparten comando API con estados true/false.`;
  updateSafety();
}

function renderApiCommandCatalog() {
  const grid = $("#api-command-grid"); grid.replaceChildren();
  const count = $("#api-command-count");
  count.textContent = commands.length === 12 ? "12 / 12 comandos" : `${commands.length} activos`;
  $("#api-command-title").textContent = activeSource === "sensors"
    ? "12 comandos API ↔ sensores y controles táctiles"
    : "12 comandos API ↔ gestos CV";
  if (!commands.length) {
    const empty = document.createElement("p"); empty.className = "subtle-message";
    empty.textContent = "No hay comandos activos para esta unidad."; grid.append(empty);
    return;
  }
  const rows = [...commands].sort((a, b) => Number(a.codigo) - Number(b.codigo));
  const bindingsFn = activeSource === "sensors" ? motionBindingsForCommand : gestureBindingsForCommand;
  for (const command of rows) {
    const bindings = bindingsFn(command);
    const card = document.createElement("article"); card.className = "api-command-card";
    const code = document.createElement("span"); code.className = "api-command-code"; code.textContent = `CÓDIGO ${command.codigo}`;
    const name = document.createElement("strong"); name.textContent = command.nombre;
    const gesture = document.createElement("small"); gesture.className = "api-command-gesture";
    gesture.textContent = bindings.length ? bindings.map((binding) => binding.label === binding.key ? activeEngine().label(binding.key) : binding.label).join(" / ") : "Sin correspondencia configurada";
    const id = document.createElement("small"); id.className = "api-command-id"; id.textContent = `ID API ${command.id_comando}`;
    card.append(code, name, gesture, id); grid.append(card);
  }
  renderSensorExtraControls();
}

function renderSensorExtraControls() {
  const container = $("#sensor-extra-buttons");
  if (!container) return;
  container.replaceChildren();
  const auxCommands = [
    { name: "ACTIVAR_SONIDO", key: "touch-sound" },
    { name: "ACTIVAR_MODO", key: "touch-mode" },
    { name: "ENCENDER_LED", key: "touch-led" },
  ].map((entry) => ({ ...entry, command: commands.find((item) => String(item.nombre).trim().toUpperCase() === entry.name) }));
  for (const { name, key, command } of auxCommands) {
    const isToggle = name !== "ACTIVAR_MODO";
    const nextState = isToggle ? !sensorAuxStates[name] : undefined;
    const action = name === "ACTIVAR_SONIDO" ? (sensorAuxStates[name] ? "Apagar sonido" : "Encender sonido")
      : name === "ENCENDER_LED" ? (sensorAuxStates[name] ? "Apagar LED" : "Encender LED") : "Activar modo";
    const button = document.createElement("button");
    button.className = "button button-secondary sensor-extra-button";
    button.type = "button";
    const localMode = $("#local-mode").checked;
    button.disabled = activeSource !== "sensors" || restSending || Boolean(sensorController.activeRequest)
      || (!localMode && (!sensorController.armed || !command || !getMapping(key)));
    button.textContent = action;
    button.setAttribute("aria-label", `${action} · ${name}${command ? ` · código ${command.codigo}` : " · catálogo pendiente"}`);
    button.addEventListener("click", async () => {
      if ($("#local-mode").checked) {
        if (isToggle) sensorAuxStates[name] = nextState;
        verifiedMotions.add(key);
        updateVerificationDisplay();
        $("#sensor-extra-status").textContent = `Prueba local: ${action}. No se envió REST.`;
        log(`Sensores · ${action} verificado solo en modo local.`, "sensors");
        renderSensorExtraControls();
        updateSafety();
        return;
      }
      const sendState = isToggle ? !sensorAuxStates[name] : undefined;
      button.disabled = true;
      $("#sensor-extra-status").textContent = `Enviando ${name} por REST…`;
      try {
        await sensorController.sendDiscrete(getMapping(key), key, sendState);
        if (isToggle) sensorAuxStates[name] = sendState;
        $("#sensor-extra-status").textContent = `Solicitud ${name} aceptada por REST. Revisa el evento WSS; no confirma ejecución física.`;
      } catch (error) {
        $("#sensor-extra-status").textContent = error.message;
      } finally { renderSensorExtraControls(); }
    });
    container.append(button);
  }
}

function refreshMappingOptions() {
  const selects = [...mappingSelects.values(), $("#stop-command")];
  const selectableForCommand = (id) => {
    const command = commands.find((item) => String(item.id_comando) === String(id));
    return ["ACTIVAR_SONIDO", "ENCENDER_LED"].includes(String(command?.nombre ?? "").toUpperCase());
  };
  for (const select of selects) {
    const current = select.value;
    const others = selects.filter((other) => other !== select && other.value);
    for (const option of select.options) {
      const selectedElsewhere = others.some((other) => other.value === option.value);
      option.disabled = Boolean(option.value && option.value !== current && selectedElsewhere && !selectableForCommand(option.value));
    }
  }
  const assigned = selects.map((select) => select.value).filter(Boolean);
  const distinct = new Set(assigned).size;
  const duplicateIds = [...new Set(assigned)].filter((id) => assigned.filter((value) => value === id).length > 1);
  const invalidDuplicate = duplicateIds.some((id) => activeSource === "sensors" || !selectableForCommand(id));
  $("#catalog-status").textContent = activeSource === "sensors"
    ? `Catálogo API: ${commands.length} comandos activos · ${distinct}/12 asignaciones${invalidDuplicate ? " · hay comandos duplicados que deben corregirse" : ""}.`
    : `Catálogo API: ${commands.length} comandos activos · ${distinct}/12 IDs distintos asignados${invalidDuplicate ? " · hay comandos duplicados que deben corregirse" : ""}. Encender y apagar sonido o LED comparten su comando API con estados true/false.`;
  updateVerificationDisplay();
}

function verifyCameraLocally(frame) {
  updateGestureFeedback(frame);
  if (!$("#local-mode").checked) return;
  if (frame?.bothFists) {
    if (!stopVerifiedLocally) {
      stopVerifiedLocally = true; $("#stop-command").disabled = !commands.length;
      if (activeSource === "camera") $("#stop-verification").textContent = "DETENER verificado localmente";
      log("DETENER verificado en cámara: ambos puños detectados.", "camera");
      updateSafety();
    }
    updateVerificationDisplay();
    return;
  }
  const key = frame && frame.handednessCertain && !frame.conflict ? frame.key : null;
  if (!key || !GESTURE_KEYS.includes(key)) { localCandidate = null; localCandidateSince = 0; return; }
  const now = performance.now();
  if (key !== localCandidate) { localCandidate = key; localCandidateSince = now; return; }
  if (now - localCandidateSince < CONFIG.stableGestureMs || verifiedGestures.has(key)) return;
  verifiedGestures.add(key);
  const status = gestureStatusElements.get(key);
  if (status && activeSource === "camera") status.textContent = "Verificado en modo local · asignación habilitada";
  updateVerificationDisplay();
  log(`${gestureEngine.label(key)} verificado en modo local.`, "camera");
  updateSafety();
}

function verifySensorsLocally(frame) {
  updateSensorFeedback(frame);
  if (!$("#local-mode").checked) return;
  const now = performance.now();
  const isNeutral = Boolean(frame && frame.sensorHealthy && motionEngine.calibration && !frame.conflict && !frame.ambiguous && !frame.key);
  if (isNeutral) {
    if (verifiedMotions.size > 0 && !stopMotionVerifiedLocally) {
      if (sensorLocalCandidate !== "__neutral__") {
        sensorLocalCandidate = "__neutral__";
        sensorLocalCandidateSince = now;
        return;
      }
      if (now - sensorLocalCandidateSince >= CONFIG.neutralStopStableMs) {
        stopMotionVerifiedLocally = true;
        $("#stop-command").disabled = !commands.length;
        if (activeSource === "sensors") $("#stop-verification").textContent = "DETENER verificado localmente";
        log("DETENER verificado en sensores: regreso a posición neutral.", "sensors");
        updateVerificationDisplay();
        updateSafety();
      }
    } else {
      sensorLocalCandidate = null;
      sensorLocalCandidateSince = 0;
    }
    return;
  }
  const key = frame && frame.sensorHealthy && !frame.conflict && !frame.ambiguous ? frame.key : null;
  if (!key || !MOTION_KEYS.includes(key)) { sensorLocalCandidate = null; sensorLocalCandidateSince = 0; return; }
  if (!frame.transient) {
    if (key !== sensorLocalCandidate) { sensorLocalCandidate = key; sensorLocalCandidateSince = now; return; }
    if (now - sensorLocalCandidateSince < CONFIG.sensorStableMs) return;
  }
  if (verifiedMotions.has(key)) return;
  verifiedMotions.add(key);
  const status = gestureStatusElements.get(key);
  if (status && activeSource === "sensors") status.textContent = "Verificado en modo local · asignación habilitada";
  updateVerificationDisplay();
  log(`${motionEngine.label(key)} verificado en modo local.`, "sensors");
  updateSafety();
}

function renderMeasurements(frame) {
  const lines = (frame?.hands ?? []).map(({ side, measures }) => {
    if (!measures) return "";
    const fmt = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : "—");
    const a = measures.wrist; const b = measures.landmark9;
    const angles = Object.entries(measures.fingerAngles).map(([name, angle]) => `${name} ${fmt(angle, 0)}°`).join(" · ");
    return `${side === "left" ? "Izq." : "Der."} · 0(${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.z)}) → 9(${fmt(b.x)}, ${fmt(b.y)}, ${fmt(b.z)}) · palma ${fmt(measures.yaw)} / ${fmt(measures.pitch)} rad · ${angles} · pinza ${fmt(measures.pinchRatio)}`;
  }).filter(Boolean);
  $("#hand-measurements").textContent = lines.join(" | ") || "Activa la cámara para observar x, y, z y medidas.";
}

async function loadCommandCatalog() {
  const id = Number($("#vehicle-id").value);
  if (!Number.isInteger(id) || id < 1) throw new Error("ID de vehículo inválido.");
  $("#api-command-status").textContent = `Consultando comandos de la unidad ${id}…`;
  const nextCommands = await api.getCommandsForDisplay(id);
  commands = nextCommands;
  vehicle = { id_vehiculo: id };
  if (!healthReportsRds) service("rds", "online", "Catálogo leído vía API");
  renderApiCommandCatalog(); renderMapping();
  $("#api-command-status").textContent = commands.length === 12
    ? `Los 12 comandos activos de la unidad ${id} llegaron desde la API.`
    : `La API devolvió ${commands.length} comandos activos para la unidad ${id}; se muestran los que realmente reportó.`;
  $("#reload-catalog").disabled = false;
  log(`Catálogo consultado para la unidad ${id}: ${commands.length} movimientos activos.`, "api");
}

async function loadVehicleAndCommands() {
  const id = Number($("#vehicle-id").value);
  if (!Number.isInteger(id) || id < 1) throw new Error("ID de vehículo inválido.");
  const [nextVehicle, nextCommands] = await Promise.all([api.getVehicle(id), api.getCommands(id)]);
  vehicle = nextVehicle; commands = nextCommands; apiError = false;
  service("api", "online", "API REST disponible");
  if (!healthReportsRds) service("rds", "online", "Lectura RDS vía API");
  renderApiCommandCatalog(); renderMapping();
  $("#api-command-status").textContent = commands.length === 12
    ? `Los 12 comandos de la unidad ${id} llegaron desde la API con tu sesión.`
    : `La API devolvió ${commands.length} comandos activos para la unidad ${id}.`;
  $("#reload-catalog").disabled = false;
  $("#rest-request-detail").textContent = "Sin solicitudes para esta unidad.";
  $("#wss-summary").textContent = "Sin recibir"; $("#event-status").textContent = "Sin eventos";
  $("#wss-event-time").textContent = "Sin mensajes en esta conexión."; $("#wss-payload").textContent = "Sin mensajes.";
  log(`Vehículo ${id} validado; catálogo con ${commands.length} comandos.`, "api");
  syncVoiceContext();
}

async function switchActiveSource(nextSource) {
  if (nextSource === activeSource) return;
  if (joystickArmed) await stopJoystick("Cambio de fuente de control");
  if (activeSource === "camera") {
    await cameraController.stop("Cambio a fuente de sensores");
    if (camera.active || tracker) await stopCamera();
  } else {
    await sensorController.stop("Cambio a fuente de cámara");
    if (sensors.active) await stopSensors("Cambio a cámara CV");
  }
  activeSource = nextSource;
  renderApiCommandCatalog();
  renderMapping();
  syncCalibrationBannerForSource();
  updateVerificationDisplay();
  updateSafety(`Fuente activa: ${nextSource === "sensors" ? "Sensores IMU del teléfono" : "Cámara CV"}.`);
}

async function startSensors() {
  if (sensorsStarting || sensors.active) return;
  sensorsStarting = true;
  $("#sensors-start").disabled = true;
  try {
    if (joystickArmed) await stopJoystick("Sensores toman el control");
    await switchActiveSource("sensors");
    await sensors.start();
    $("#sensors-stop").disabled = false;
    $("#sensors-calibrate").disabled = false;
    log("Sensores del teléfono iniciados (orientación y aceleración locales).", "sensors");
  } catch (error) {
    service("sensors", "error", error.message.slice(0, 42));
    $("#sensor-test-feedback").textContent = error.message;
    log(error.message, "error");
  } finally {
    sensorsStarting = false;
    $("#sensors-start").disabled = sensors.active;
    updateSafety();
  }
}

async function stopSensors(reason = "Sensores detenidos") {
  await sensorController.stop(reason);
  sensors.stop(reason);
  motionEngine.calibration = null;
  motionEngine.reset();
  lastSensorSample = null;
  lastSensorFrame = null;
  $("#sensors-start").disabled = false;
  $("#sensors-stop").disabled = true;
  $("#sensors-calibrate").disabled = true;
  $("#sensors-calibrate").textContent = "Calibrar postura neutra";
  $("#sensor-health-badge").textContent = "Sin lecturas";
  updateSensorVisualizer(sensorVisualElements, { label: "Sensores detenidos" }, null);
  syncCalibrationBannerForSource();
  updateSafety(`${reason}. Control desarmado.`);
}

async function startCamera() {
  if (cameraStarting || camera.active) return; cameraStarting = true; $("#camera-start").disabled = true;
  try {
    if (joystickArmed) await stopJoystick("Cámara toma el control");
    await switchActiveSource("camera");
    service("camera", "checking", "Solicitando permiso…");
    await camera.start();
    $(".camera-stage").classList.add("is-live");
    service("camera", "checking", "Cargando detector de manos…");
    tracker = new HandTracker({
      video: $("#camera-video"),
      canvas: $("#landmark-canvas"),
      onResult: (result) => {
        lastFrame = gestureEngine.detect(result);
        $("#hand-count").textContent = `${lastFrame.hands.length} / 2 manos`;
        const sideText = lastFrame.hands.map((hand) => (hand.side === "left" ? "Mano izquierda" : "Mano derecha")).join(" · ") || "Sin manos";
        if (sideText !== lastHandSides) { lastHandSides = sideText; $("#hand-sides").textContent = sideText; }
        $("#gesture-label").textContent = lastFrame.gesture;
        renderMeasurements(lastFrame);
        verifyCameraLocally(lastFrame);
        cameraController.update(lastFrame);
        updateSafety();
      },
      onError: (error) => {
        log(`Detector detenido: ${error.message}`, "error");
        service("camera", "error", "Error del detector");
        void cameraController.stop("Error del detector");
      },
    });
    try { await tracker.initialize(); }
    catch (gpuError) { log(`Aceleración GPU no disponible (${gpuError.message}); intentando CPU.`, "info"); await tracker.initializeCpu(); }
    tracker.start(); service("camera", "online", "Activa · solo local");
    $("#camera-stop").disabled = false; $("#calibrate-button").disabled = false;
    log("Cámara activa; video e inferencia permanecen en este dispositivo.", "camera");
  } catch (error) {
    camera.stop(); tracker?.close(); tracker = null; $(".camera-stage").classList.remove("is-live");
    service("camera", "error", error.message.slice(0, 38)); log(error.message, "error");
  } finally { cameraStarting = false; $("#camera-start").disabled = camera.active; updateSafety(); }
}

async function stopCamera() {
  void cameraController.stop("Cámara cerrada"); tracker?.close(); tracker = null; camera.stop(); gestureEngine.calibration = null; lastFrame = null;
  $(".camera-stage").classList.remove("is-live"); $("#camera-start").disabled = false; $("#camera-stop").disabled = true;
  $("#calibrate-button").disabled = true; $("#calibrate-button").textContent = "Calibrar ambas manos";
  syncCalibrationBannerForSource();
  $("#hand-count").textContent = "0 / 2 manos"; $("#hand-sides").textContent = "Sin manos"; lastHandSides = "Sin manos"; $("#gesture-label").textContent = "Esperando cámara";
  service("camera", "offline", "Sin iniciar"); updateSafety("Cámara cerrada. El envío está desarmado.");
}

sensors.addEventListener("state", (event) => {
  const { state, message } = event.detail;
  service("sensors", state, message);
  if (state === "error") {
    $("#sensor-health-badge").textContent = "Error de sensores";
    $("#sensor-test-feedback").textContent = message;
  }
});

sensors.addEventListener("reading", (event) => {
  lastSensorSample = event.detail;
  if (activeSource !== "sensors") return;
  $("#sensor-health-badge").textContent = event.detail.sensorHealthy
    ? event.detail.motionHealthy ? `Orientación + aceleración (${event.detail.sampleCount})` : "Orientación activa · aceleración n/d"
    : "Esperando orientación";
  lastSensorFrame = motionEngine.detect(event.detail);
  updateSensorVisualizer(sensorVisualElements, lastSensorFrame, event.detail);
  verifySensorsLocally(lastSensorFrame);
  sensorController.update(lastSensorFrame);
  updateSafety();
});

sensors.addEventListener("loss", (event) => {
  const { message } = event.detail;
  $("#sensor-health-badge").textContent = "Pérdida de sensores";
  $("#sensor-test-feedback").textContent = message;
  updateSensorVisualizer(sensorVisualElements, { label: message }, { sensorHealthy: false });
  log(message, "error");
  if (sensorController.armed) {
    sensorController.triggerTrackingLoss(message);
  }
  updateSafety(message);
});

bindTabs((panel) => {
  if (panel !== "control" && joystickArmed) void stopJoystick("Cambio de sección · joystick desarmado");
  if (panel === "control") {
    if (cameraController.armed) void cameraController.stop("Cambio a joystick/gemelo");
    if (sensorController.armed) void sensorController.stop("Cambio a joystick/gemelo");
  }
  if (panel !== "voice") {
    voiceSourceReady = false;
    sendVoiceMessage({ type: "vision-voice-ready", ready: false });
    sendVoiceMessage({ type: "vision-disarm-voice", reason: "Cambiaste a otra sección de Visión." });
  }
  if (panel === "voice") {
    voiceSourceReady = false;
    sendVoiceMessage({ type: "vision-voice-ready", ready: false });
    syncVoiceContext();
    void (async () => {
      try {
        await cameraController.stop("Cambio a control por voz");
        await sensorController.stop("Cambio a control por voz");
        if (camera.active || tracker) await stopCamera();
        if (sensors.active) await stopSensors("Cambio a control por voz");
      } catch (error) {
        log(`No se pudo detener por completo la otra fuente antes de usar Voz IA: ${error.message}`, "error");
      } finally {
        const safeForVoice = !joystickArmed && !cameraController.armed && !sensorController.armed && !camera.active && !sensors.active && !tracker;
        voiceSourceReady = safeForVoice;
        if (!$("#panel-voice").hidden) sendVoiceMessage({ type: "vision-voice-ready", ready: safeForVoice });
      }
    })();
  }
  if (panel === "sensors" && activeSource !== "sensors") void switchActiveSource("sensors");
  if (panel === "camera" && activeSource !== "camera") void switchActiveSource("camera");
});

document.querySelectorAll("[data-open-panel]").forEach((button) => button.addEventListener("click", () => {
  document.querySelector(`.view-tab[data-panel="${button.dataset.openPanel}"]`)?.click();
}));
document.querySelectorAll("[data-clear-activity]").forEach((button) => button.addEventListener("click", () => {
  const target = button.dataset.clearActivity === "sensors" ? "sensor" : button.dataset.clearActivity;
  document.getElementById(`${target}-activity-log`)?.replaceChildren();
}));

$("#sensors-start").addEventListener("click", startSensors);
$("#sensors-stop").addEventListener("click", () => void stopSensors("Sensores detenidos por el usuario"));
$("#sensors-calibrate").addEventListener("click", () => {
  const result = motionEngine.calibrate(lastSensorSample);
  setCalibrationStatus(result.message, result.ok ? "ready" : "error");
  $("#sensors-calibrate").textContent = result.ok ? "Recalibrar postura neutra" : "Calibrar postura neutra";
  $("#safety-status").textContent = result.message;
  log(result.message, result.ok ? "sensors" : "error");
  updateSensorFeedback(lastSensorFrame);
  updateSafety();
});

$("#stop-command").addEventListener("change", () => { refreshMappingOptions(); updateSafety(); });
$("#camera-start").addEventListener("click", startCamera);
$("#camera-stop").addEventListener("click", stopCamera);
$("#calibrate-button").addEventListener("click", () => {
  if (!lastFrame?.bothHandsPresent || !lastFrame.hands.some((hand) => hand.side === "left") || !lastFrame.hands.some((hand) => hand.side === "right")) {
    const message = "Falta identificar las dos manos. Colócalas juntas frente a la cámara y vuelve a pulsar calibrar.";
    setCalibrationStatus(message, "error"); $("#safety-status").textContent = message; return;
  }
  const result = gestureEngine.calibrate(lastFrame.hands);
  setCalibrationStatus(result.ok ? "Calibrada · mano izquierda y mano derecha identificadas. Ya puedes probar los gestos." : result.message, result.ok ? "ready" : "error");
  $("#calibrate-button").textContent = result.ok ? "Recalibrar manos" : "Calibrar ambas manos";
  $("#safety-status").textContent = result.ok ? "Calibración completada. Ahora prueba los gestos en modo local." : result.message;
  log(result.message, result.ok ? "camera" : "error"); updateSafety();
});

$("#local-mode").addEventListener("change", () => {
  const wasLocal = previousLocalMode;
  previousLocalMode = $("#local-mode").checked;
  if ($("#local-mode").checked) {
    void activeController().stop("Modo local activado");
    if (joystickArmed && !joystickPending) void stopJoystick("Modo local activado", { forceNetwork: !wasLocal });
  }
  updateSafety();
});
$("#physical-disconnected").addEventListener("change", () => {
  if (!physicalConfirmed()) void activeController().stop("Confirmación de hardware retirada");
  if (!physicalConfirmed() && joystickArmed && !$("#local-mode").checked) void stopJoystick("Confirmación de hardware retirada");
  updateSafety();
});

$("#joystick-arm").addEventListener("click", () => {
  if (joystickArmed) { void stopJoystick("Joystick desarmado por el usuario"); return; }
  void armJoystick().catch((error) => updateJoystickUi(error.message));
});
$("#joystick-stop").addEventListener("click", () => void stopJoystick("DETENER pulsado por el usuario"));
for (const button of document.querySelectorAll("[data-joystick-command]")) {
  button.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.setPointerCapture?.(event.pointerId);
    handleJoystickPress(button);
  });
  button.addEventListener("pointerup", releaseJoystick);
  button.addEventListener("pointercancel", releaseJoystick);
  button.addEventListener("lostpointercapture", releaseJoystick);
  button.addEventListener("keydown", (event) => {
    if (event.repeat || !["Enter", " "].includes(event.key)) return;
    event.preventDefault(); handleJoystickPress(button);
  });
  button.addEventListener("keyup", (event) => { if (["Enter", " "].includes(event.key)) releaseJoystick(); });
}

$("#arm-button").addEventListener("click", async () => {
  try {
    if (joystickArmed) await stopJoystick("Cambio a control por sensores/cámara");
    if (activeSource === "sensors" && !motionEngine.calibration) throw new Error("Calibra la postura neutra del teléfono antes de habilitar.");
    if (activeSource === "camera" && !gestureEngine.calibration) throw new Error("Calibra el centro con ambas manos antes de habilitar.");
    const doneCount = activeSource === "sensors" ? verifiedMotions.size : verifiedCommandCount();
    if (doneCount < requiredVerificationTotal() || !isStopVerified()) {
      throw new Error(`Verifica los ${requiredVerificationTotal()} movimientos y el retorno a DETENER en modo local.`);
    }
    if (activeKeys().some((key) => !getMapping(key)) || !$("#stop-command").value) throw new Error("Asigna desde el catálogo API los movimientos y DETENER.");
    if (!hasValidCommandAssignments()) throw new Error(`Asigna los ${requiredCommandTotal()} comandos reales del catálogo.`);
    activeController().start();
    updateSafety(`Envío habilitado (${activeSource === "sensors" ? "Sensores" : "Cámara"}). Los comandos usan IDs reales del catálogo API.`);
    log(`Control REST armado desde ${activeSource === "sensors" ? "sensores del teléfono" : "cámara CV"} con ${requiredCommandTotal()} asignaciones del catálogo.`, "safety");
  } catch (error) {
    updateSafety(error.message);
  }
});

$("#stop-button").addEventListener("click", () => { void activeController().stop("DETENER solicitado por el usuario"); });

async function checkApiConnection() {
  const button = $("#api-check");
  button.disabled = true; button.textContent = "Comprobando…";
  service("api", "checking", "Comprobando /health…");
  try {
    const health = await api.health();
    apiError = false;
    service("api", "online", health?.api ?? health?.status ?? "Disponible · /health");
    const db = health?.rds ?? health?.database ?? health?.db ?? health?.checks?.database;
    if (typeof db === "string" || typeof db === "boolean") {
      healthReportsRds = true;
      const databaseAvailable = db === true || ["ok", "available", "disponible"].includes(String(db).toLowerCase());
      service("rds", databaseAvailable ? "online" : "error", String(db));
    } else {
      healthReportsRds = false;
      service("rds", "unknown", "Sin campo DB en /health");
    }
    button.textContent = "API conectada";
    log("Conexión pública con la API confirmada mediante GET /health; no se inició sesión.", "api");
    try { await loadCommandCatalog(); }
    catch (catalogError) {
      $("#api-command-status").textContent = `La API responde, pero el catálogo necesita sesión: ${catalogError.message}`;
      $("#api-command-count").textContent = "Inicia sesión para ver los comandos";
      $("#catalog-status").textContent = "Conecta tu cuenta para cargar los 12 comandos API y asignarlos. La prueba local funciona sin iniciar sesión.";
      log(catalogError.message, "error");
    }
  } catch (error) {
    apiError = true;
    const issue = apiErrorSummary(error);
    service("api", "error", issue.short);
    service("rds", "unknown", "Sin verificar");
    button.textContent = "Reintentar API"; button.title = issue.detail; log(issue.detail, "error");
  } finally { button.disabled = false; updateSafety(); }
}

$("#api-check").addEventListener("click", checkApiConnection);
$("#reload-catalog").addEventListener("click", async () => {
  try { await loadCommandCatalog(); }
  catch (error) { $("#api-command-status").textContent = error.message; $("#catalog-status").textContent = error.message; log(error.message, "error"); }
});

$("#vehicle-id").addEventListener("change", async () => {
  await stopJoystick("Cambio de unidad");
  voiceSourceReady = false;
  sendVoiceMessage({ type: "vision-voice-ready", ready: false });
  sendVoiceMessage({ type: "vision-disarm-voice", reason: "Cambiaste la unidad de Visión." });
  await cameraController.stop("Cambio de unidad");
  await sensorController.stop("Cambio de unidad");
  vehicle = null; commands = []; renderMapping(); $("#reload-catalog").disabled = false;
  suppressWsReconnect = true; ws.disconnect("Cambio de vehículo"); suppressWsReconnect = false;
  if (api.token) {
    ws.connect(Number($("#vehicle-id").value), api.token);
    try { await loadVehicleAndCommands(); } catch (error) { $("#catalog-status").textContent = error.message; log(error.message, "error"); updateSafety(); }
  } else {
    try { await loadCommandCatalog(); } catch (error) { $("#api-command-status").textContent = error.message; $("#catalog-status").textContent = error.message; log(error.message, "error"); }
  }
  syncVoiceContext();
  if (!$("#panel-voice").hidden && !joystickArmed && !cameraController.armed && !sensorController.armed && !camera.active && !sensors.active && !tracker) {
    voiceSourceReady = true; sendVoiceMessage({ type: "vision-voice-ready", ready: true });
  }
});

$("#clear-log").addEventListener("click", () => $("#event-log").replaceChildren());

if (embeddedControl && window.parent !== window) {
  let frameResizeQueued = false;
  const reportFrameHeight = () => {
    if (frameResizeQueued) return;
    frameResizeQueued = true;
    requestAnimationFrame(() => {
      frameResizeQueued = false;
      const height = Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
      parent.postMessage({ type: "vision-height", height }, location.origin);
    });
  };
  new ResizeObserver(reportFrameHeight).observe(document.documentElement);
  window.addEventListener("load", reportFrameHeight);
  window.addEventListener("resize", reportFrameHeight);
  reportFrameHeight();
}

function handleControllerState(sourceName, event) {
  if (sourceName !== activeSource && !["disarmed", "stop-accepted", "error"].includes(event.detail.state)) return;
  const { state, message, extra } = event.detail;
  if (state === "sending" || state === "stopping") restSending = true;
  if (["accepted", "stop-accepted", "disarmed", "error"].includes(state)) restSending = false;
  if (state === "accepted" || state === "stop-accepted") { apiError = false; service("api", "online", `REST aceptó HTTP ${extra?.status ?? "200"}`); }
  if (state === "error") { apiError = true; service("api", "error", message.slice(0, 42)); }
  if (state === "armed") { apiError = false; wssError = false; }
  if (extra?.commandId) {
    const command = commands.find((item) => Number(item.id_comando) === extra.commandId);
    const stateLabel = typeof extra.outputState === "boolean" ? (extra.outputState ? "ENCENDER" : "APAGAR") : null;
    $("#requested-command").textContent = command
      ? `${stateLabel ? `${stateLabel} · ` : ""}${command.nombre} · código ${command.codigo}`
      : `Comando ${extra.commandId}`;
    const requestDetails = [
      `Fuente: ${sourceName === "sensors" ? "Sensores IMU del teléfono" : "Cámara CV"}`,
      `Vehículo (ruta): ${extra.vehicleId ?? "sin dato"}`,
      `ID comando enviado: ${extra.commandId}`,
      ...(command ? [`Código del catálogo: ${command.codigo}`, `Nombre del catálogo: ${command.nombre}`] : []),
      ...(typeof extra.outputState === "boolean" ? [`estado_salida enviado: ${extra.outputState}`] : []),
      `Origen REST: ${CONFIG.movementOrigin}`,
      `Entrada: ${extra.gesture ?? "sin dato"}`,
      `Hora de solicitud local (cliente): ${extra.requestedAt ? new Date(extra.requestedAt).toLocaleString("es-MX") : "sin dato"}`,
    ];
    $("#rest-request-detail").textContent = requestDetails.join("\n");
  }
  $("#request-status").textContent = state === "accepted" ? `HTTP aceptado · ${message}` : state === "sending" ? `Solicitud en curso · ${message}` : message;
  $("#rest-summary").textContent = state === "accepted" || state === "stop-accepted"
    ? `HTTP ${extra?.status ?? "aceptado"}` : ({ sending: "Enviando comando", stopping: "Enviando DETENER", error: "Error", conflict: "Conflicto · DETENER" })[state] ?? state;
  $("#safety-status").textContent = message; log(message, state);
  updateSafety(message);
}

cameraController.addEventListener("state", (event) => handleControllerState("camera", event));
sensorController.addEventListener("state", (event) => handleControllerState("sensors", event));

ws.addEventListener("state", (event) => {
  const { state, message } = event.detail; service("wss", state, message);
  const intentionalClose = /Cambio de vehículo|Sesión cerrada|Página cerrada/.test(message);
  if ((state === "offline" || state === "error") && !suppressWsReconnect && !stopped && !intentionalClose) {
    wssError = true;
    if (joystickArmed && !$("#local-mode").checked) void stopJoystick("WSS perdido · joystick desarmado");
    if (activeController().armed) void activeController().stop("WSS perdido · rearme manual requerido");
    const authRejected = /WSS cerrado \(1008\)/.test(message);
    if (authRejected) {
      service("wss", "error", "Sesión WSS vencida o sin permiso; vuelve a iniciar sesión");
    } else if (api.token) {
      clearTimeout(reconnectTimer);
      const delay = Math.min(1000 * (2 ** reconnectAttempts), 16000);
      reconnectAttempts += 1;
      reconnectTimer = setTimeout(() => ws.connect(vehicle?.id_vehiculo || Number($("#vehicle-id").value) || CONFIG.defaultVehicleId, api.token), delay);
    }
  }
  if (state === "online") { wssError = false; reconnectAttempts = 0; stopped = false; clearTimeout(reconnectTimer); }
  updateSafety();
});

ws.addEventListener("message", (event) => {
  const { payload, raw, isJson, receivedAt } = event.detail;
  const type = payload && typeof payload === "object" ? payload.tipo : null;
  const localTime = new Intl.DateTimeFormat("es-MX", { dateStyle: "short", timeStyle: "medium" }).format(new Date(receivedAt));
  $("#event-status").textContent = type ?? (isJson ? "JSON recibido" : "Mensaje no JSON");
  $("#wss-summary").textContent = type ?? (isJson ? "JSON recibido" : "Mensaje no JSON");
  $("#wss-event-time").textContent = `Recibido por este navegador: ${localTime}`;
  $("#wss-payload").textContent = raw;
  const command = payload && typeof payload === "object"
    ? commands.find((item) => Number(item.id_comando) === Number(payload.comando_id)) : null;
  if (command && ["movimiento_individual", "comando_ejecutado", "orden_ejecutada"].includes(String(type ?? "").toLowerCase())) {
    animateTwin(command.nombre);
  }
  const eventDetails = [type ?? (isJson ? "JSON" : "Mensaje")];
  if (command) eventDetails.push(command.nombre);
  else if (payload?.nombre) eventDetails.push(String(payload.nombre));
  if (payload?.codigo !== undefined && payload.codigo !== null) eventDetails.push(`código ${payload.codigo}`);
  if (payload?.origen) eventDetails.push(`origen ${payload.origen}`);
  if (payload?.texto) eventDetails.push(String(payload.texto));
  log(`WSS · ${eventDetails.join(" · ")} · ${localTime}`, "wss");
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden && joystickArmed) void stopJoystick("Pestaña no visible · joystick desarmado");
  if (document.hidden && activeController().armed) {
    void activeController().stop("Pestaña no visible");
  }
});

window.addEventListener("pagehide", () => {
  stopped = true; clearTimeout(reconnectTimer);
  tracker?.close(); camera.stop(); sensors.destroy();
  ws.disconnect("Página cerrada");
  cameraController.destroy(); sensorController.destroy();
  excavatorTwin?.destroy();
});

async function init() {
  $("#vehicle-id").value = String(CONFIG.defaultVehicleId);
  void createExcavatorTwin($("#excavator-canvas"), $("#twin-caption")).then((twin) => {
    excavatorTwin = twin;
    if (lastTwinCommand) excavatorTwin.command(lastTwinCommand);
    updateJoystickUi();
  }).catch((error) => {
    $("#twin-caption").textContent = `No se pudo cargar el render 3D: ${error.message}`;
    $("#joystick-status").textContent = "Revisa la conexión para cargar el modelo 3D.";
    log(`Modelo 3D no disponible: ${error.message}`, "error");
  });
  service("wss", "offline", "Inicia sesión para conectar WSS");

  const motionSupport = checkMotionSupport();
  if (motionSupport.supported) {
    $("#sensor-support").textContent = motionSupport.requiresPermission
      ? "Sensor de orientación compatible (iOS/Safari): pulsa “Iniciar sensores” para dar permiso. La aceleración es opcional."
      : "Navegador compatible con orientación α, β y γ. La aceleración se muestra si el teléfono la ofrece.";
    service("sensors", "offline", "Listos · falta iniciar");
  } else {
    const issue = motionSupport.secure ? "Orientación del dispositivo no disponible" : "Se requiere HTTPS o localhost";
    $("#sensor-support").textContent = `No se pueden usar sensores de movimiento: ${issue}.`;
    service("sensors", "error", issue);
    $("#sensors-start").disabled = true;
  }

  const browser = await checkBrowser();
  if (browser.supported) {
    $("#browser-support").textContent = `Navegador compatible · cámara: ${browser.permission}. Pulsa “Iniciar cámara” para solicitar permiso.`;
    service("camera", "offline", "Lista · falta iniciar");
  } else {
    const issue = browser.secure ? "API de cámara no disponible" : "Se requiere HTTPS o localhost";
    $("#browser-support").textContent = `No se puede usar la cámara: ${issue}.`;
    service("camera", "error", issue);
    $("#camera-start").disabled = true;
  }

  try {
    const health = await api.health();
    apiError = false;
    service("api", "online", health?.api ?? health?.status ?? "Disponible · /health");
    const db = health?.rds ?? health?.database ?? health?.db ?? health?.checks?.database;
    if (typeof db === "string" || typeof db === "boolean") {
      healthReportsRds = true;
      const databaseAvailable = db === true || ["ok", "available", "disponible"].includes(String(db).toLowerCase());
      service("rds", databaseAvailable ? "online" : "error", String(db));
    } else {
      healthReportsRds = false;
      service("rds", "unknown", "Sin campo DB en /health");
    }
    try { await loadCommandCatalog(); }
    catch (catalogError) {
      $("#api-command-status").textContent = `La API responde, pero el catálogo necesita sesión: ${catalogError.message}`;
      $("#api-command-count").textContent = "Inicia sesión para ver los comandos";
      $("#catalog-status").textContent = "Conecta tu cuenta para cargar los 12 comandos API y asignarlos. La prueba local funciona sin iniciar sesión.";
      log(catalogError.message, "error");
    }
  } catch (error) {
    const issue = apiErrorSummary(error);
    apiError = true;
    service("api", "error", issue.short);
    $("#api-check").title = issue.detail;
    service("rds", "unknown", "Sin verificar");
    log(issue.detail, "error");
  }
  syncCalibrationBannerForSource();
  updateVerificationDisplay();
  updateSafety();
}

function logoutAccount() {
  void stopJoystick("Sesión cerrada");
  sendVoiceMessage({ type: "vision-disarm-voice", reason: "Sesión de Visión cerrada." });
  void cameraController.stop("Sesión cerrada");
  void sensorController.stop("Sesión cerrada");
  ws.disconnect("Sesión cerrada");
  api.logout(); vehicle = null;
  syncVoiceContext();
  $("#account-label").textContent = "Modo local";
  $("#account-open").textContent = "Conectar cuenta";
  service("wss", "offline", "Inicia sesión para conectar WSS");
  updateSafety("Sesión cerrada. Las pruebas locales de sensores y cámara siguen disponibles.");
}

$("#account-open").addEventListener("click", () => {
  if (api.token) { logoutAccount(); return; }
  $("#login-error").textContent = "";
  $("#login-dialog").showModal();
});
$("#login-dialog-close").addEventListener("click", () => $("#login-dialog").close());
$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#login-submit"); submit.disabled = true; submit.textContent = "Conectando…";
  $("#login-error").textContent = "";
  try {
    const user = await api.login($("#login-email").value.trim(), $("#login-password").value);
    $("#account-label").textContent = user?.nombre ?? user?.correo ?? $("#login-email").value.trim();
    $("#account-open").textContent = "Cerrar sesión";
    await loadVehicleAndCommands();
    ws.connect(vehicle?.id_vehiculo ?? Number($("#vehicle-id").value) ?? CONFIG.defaultVehicleId, api.token);
    syncVoiceContext();
    $("#login-dialog").close();
    log("Sesión autorizada; REST disponible y WSS conectando con la cuenta.", "safety");
  } catch (error) {
    $("#login-error").textContent = error.message;
    log(`No se pudo iniciar sesión: ${error.message}`, "error");
  } finally { submit.disabled = false; submit.textContent = "Conectar"; updateSafety(); }
});

void init();
