const CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

export const HAND_CONNECTIONS = Object.freeze(CONNECTIONS.map((edge) => Object.freeze(edge)));
export const GESTURE_KEYS = Object.freeze([
  "right-open", "right-point", "right-two", "right-three",
  "left-open", "left-point", "left-two", "left-three", "left-pinky", "left-sound-off",
  "right-pinch", "right-pinky", "right-led-off",
]);

/** Mapeo de cada intención a nombres del catálogo real; los IDs vienen de la API.
 * false apaga las salidas conmutables según el contrato estado_salida.
 */
export const COMMAND_NAMES_BY_GESTURE = Object.freeze({
  "right-open": Object.freeze({ names: ["AVANZAR"] }),
  "right-point": Object.freeze({ names: ["RETROCEDER"] }),
  "right-two": Object.freeze({ names: ["GIRAR_IZQUIERDA"] }),
  "right-three": Object.freeze({ names: ["GIRAR_DERECHA"] }),
  "left-open": Object.freeze({ names: ["SUBIR_PALA"] }),
  "left-point": Object.freeze({ names: ["BAJAR_PALA"] }),
  "left-two": Object.freeze({ names: ["PALA_IZQUIERDA"] }),
  "left-three": Object.freeze({ names: ["PALA_DERECHA"] }),
  "left-sound-off": Object.freeze({ names: ["ACTIVAR_SONIDO"], outputState: false }),
  "right-pinch": Object.freeze({ names: ["ACTIVAR_SONIDO"], outputState: true }),
  "left-pinky": Object.freeze({ names: ["ACTIVAR_MODO"] }),
  "right-pinky": Object.freeze({ names: ["ENCENDER_LED"], outputState: true }),
  "right-led-off": Object.freeze({ names: ["ENCENDER_LED"], outputState: false }),
});

const MIDPOINT_INDICES = [0, 5, 9, 13, 17];
const FINGER_JOINTS = {
  thumb: [[1, 2, 3], [2, 3, 4]], index: [[5, 6, 7], [6, 7, 8]],
  middle: [[9, 10, 11], [10, 11, 12]], ring: [[13, 14, 15], [14, 15, 16]],
  pinky: [[17, 18, 19], [18, 19, 20]],
};

export function normalizeCommandName(value = "") {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

export function palmCenter(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  return MIDPOINT_INDICES.reduce((point, index) => ({ x: point.x + landmarks[index].x / MIDPOINT_INDICES.length,
    y: point.y + landmarks[index].y / MIDPOINT_INDICES.length }), { x: 0, y: 0 });
}

function distance3d(a, b) { return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0)); }

function angleAt(a, vertex, c) {
  const ab = [a.x - vertex.x, a.y - vertex.y, (a.z ?? 0) - (vertex.z ?? 0)];
  const cb = [c.x - vertex.x, c.y - vertex.y, (c.z ?? 0) - (vertex.z ?? 0)];
  const mag = Math.hypot(...ab) * Math.hypot(...cb);
  if (mag < 1e-8) return null;
  const cosine = Math.max(-1, Math.min(1, ab.reduce((sum, value, i) => sum + value * cb[i], 0) / mag));
  return Math.acos(cosine) * 180 / Math.PI;
}

function meanAngles(landmarks, joints) {
  const angles = joints.map(([a, vertex, c]) => angleAt(landmarks[a], landmarks[vertex], landmarks[c])).filter(Number.isFinite);
  return angles.length ? angles.reduce((sum, value) => sum + value, 0) / angles.length : null;
}

/** Mide referencias del esquema MediaPipe: x/y normalizados y z relativo a muñeca. */
export function measureHand(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  const wrist = landmarks[0]; const palm = landmarks[9];
  const vector = { x: palm.x - wrist.x, y: palm.y - wrist.y, z: (palm.z ?? 0) - (wrist.z ?? 0) };
  const palmLength = Math.hypot(vector.x, vector.y, vector.z);
  const fingerAngles = Object.fromEntries(Object.entries(FINGER_JOINTS).map(([name, joints]) => [name, meanAngles(landmarks, joints)]));
  return {
    wrist: { x: wrist.x, y: wrist.y, z: wrist.z ?? 0 },
    landmark9: { x: palm.x, y: palm.y, z: palm.z ?? 0 },
    palmVector: vector, palmLength,
    yaw: Math.atan2(vector.x, -vector.y),
    pitch: Math.atan2(vector.z, Math.hypot(vector.x, vector.y)),
    fingerAngles,
    pinchRatio: palmLength > 1e-8 ? distance3d(landmarks[4], landmarks[8]) / palmLength : null,
  };
}

/** Solo permite una orden motriz por transición; si ambas manos piden algo,
 * el cuadro es ambiguo y el controlador no debe emitir ninguno de los dos.
 */
export function arbitrateHandCandidates(leftKey, rightKey) {
  const left = leftKey?.startsWith("left-") ? leftKey : null;
  const right = rightKey?.startsWith("right-") ? rightKey : null;
  if (left && right) return { key: null, hand: null, conflict: true };
  return { key: left ?? right, hand: left ? "left" : right ? "right" : null, conflict: false };
}

export function classifyHandPose(landmarks, { fingerExtensionAngle = 150, pinchThreshold = 0.34 } = {}) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) return null;
  const measures = measureHand(landmarks);
  const extended = Object.fromEntries(Object.entries(measures.fingerAngles).map(([name, angle]) => [name, angle !== null && angle >= fingerExtensionAngle]));
  const pinching = measures.pinchRatio !== null && measures.pinchRatio < pinchThreshold;
  const count = ["index", "middle", "ring", "pinky"].filter((name) => extended[name]).length;
  if (pinching && extended.index) return "pinch";
  if (count === 0) return "fist";
  if (count === 4) return "open";
  if (extended.index && count === 1) return "point";
  if (extended.index && extended.middle && count === 2) return "two";
  if (extended.index && extended.middle && extended.ring && count === 3) return "three";
  if (extended.pinky && count === 1) return "pinky";
  return null;
}

export function classifyRightHand(landmarks, options) {
  const pose = classifyHandPose(landmarks, options);
  return pose ? `right-${pose}` : null;
}

function handSide(result, index, minScore) {
  const row = result.handednesses?.[index]?.[0] ?? result.handedness?.[index]?.[0];
  const score = Number(row?.score ?? 0);
  const raw = String(row?.categoryName ?? row?.displayName ?? "").toLowerCase();
  if (!row || score < minScore) return { side: null, score, uncertain: true };
  // MediaPipe etiqueta con la convención de una imagen de selfie espejada;
  // la inferencia recibe el fotograma original, por eso invertimos el rótulo.
  if (raw === "left") return { side: "right", score, uncertain: false };
  if (raw === "right") return { side: "left", score, uncertain: false };
  return { side: null, score, uncertain: true };
}

/** Función pura para un landmark set. `handedness` es lateralidad ya normalizada: "left" o "right". */
export function interpretGestureCandidate({ landmarks, handedness, config = {} } = {}) {
  const side = handedness?.side ?? handedness;
  const score = Number(handedness?.score ?? 1);
  if (!Array.isArray(landmarks) || landmarks.length < 21 || !["left", "right"].includes(side))
    return { key: null, side: null, score, ambiguous: true, measures: null };
  const measures = measureHand(landmarks);
  let key = null;
  const pose = classifyHandPose(landmarks, {
      fingerExtensionAngle: config.fingerExtensionAngle ?? config.fingerExtensionAngleDegrees ?? 150,
      pinchThreshold: config.pinchThreshold ?? config.pinchRatioThreshold ?? 0.34,
  });
  if (side === "left") {
    key = ({ fist: "left-sound-off", open: "left-open", point: "left-point", two: "left-two",
      three: "left-three", pinky: "left-pinky" })[pose] ?? null;
  } else key = ({ fist: "right-led-off", open: "right-open", point: "right-point", two: "right-two",
    three: "right-three", pinch: "right-pinch", pinky: "right-pinky" })[pose] ?? null;
  return { key, side, score, ambiguous: false, measures };
}

export class GestureEngine {
  constructor({ fingerExtensionAngle = 150, pinchThreshold = 0.34, handednessMinimum = 0.6 } = {}) {
    this.config = { fingerExtensionAngle, pinchThreshold, handednessMinimum };
    this.handednessMinimum = handednessMinimum;
    this.calibration = null;
  }

  calibrate(hands) {
    const left = hands.find((hand) => hand.side === "left");
    const right = hands.find((hand) => hand.side === "right");
    if (!left || !right) return { ok: false, message: "Se necesitan ambas manos identificadas para calibrar la lateralidad." };
    this.calibration = { handedness: { left: left.score, right: right.score }, calibratedAt: Date.now() };
    return { ok: true, message: "Calibración lista. Usa poses de dedos: derecha para el carrito e izquierda para la pala y funciones." };
  }

  detect(result) {
    const landmarks = result?.landmarks ?? [];
    const hands = [];
    let uncertain = false;
    const seen = new Set();
    for (let index = 0; index < landmarks.length; index += 1) {
      const { side, score, uncertain: sideUncertain } = handSide(result, index, this.handednessMinimum);
      if (!side) { uncertain = true; continue; }
      if (seen.has(side)) { uncertain = true; continue; }
      seen.add(side);
      const candidate = interpretGestureCandidate({ landmarks: landmarks[index], handedness: { side, score }, config: this.config });
      hands.push({ ...candidate, landmarks: landmarks[index] });
    }
    const poseOptions = this.config;
    const bothFists = hands.some((hand) => hand.side === "left" && classifyHandPose(hand.landmarks, poseOptions) === "fist")
      && hands.some((hand) => hand.side === "right" && classifyHandPose(hand.landmarks, poseOptions) === "fist");
    if (bothFists) return { hands, bothHandsPresent: true, handednessCertain: !uncertain, ambiguous: false, bothFists: true, gesture: "DETENER · ambos puños", key: "stop", calibrated: Boolean(this.calibration) };

    const left = hands.find((hand) => hand.side === "left");
    const right = hands.find((hand) => hand.side === "right");
    const arbitration = arbitrateHandCandidates(left?.key, right?.key);
    const { key, hand: commandHand, conflict: simultaneousCommands } = arbitration;
    const bothHandsPresent = Boolean(left && right);
    const ambiguous = uncertain || simultaneousCommands;
    const label = simultaneousCommands ? "Conflicto · deja una mano neutral" : key ? this.label(key)
      : ambiguous || !hands.length ? "Seguimiento incompleto o lateralidad ambigua" : "Neutral · sin comando";
    return { hands, bothHandsPresent, handednessCertain: !uncertain, ambiguous, conflict: simultaneousCommands, bothFists: false,
      gesture: label, key, commandHand,
      calibrated: Boolean(this.calibration) };
  }

  label(key) {
    return ({ "right-open": "Carrito · avanzar · palma abierta", "right-point": "Carrito · retroceder · índice",
      "right-two": "Carrito · girar a la izquierda · dos dedos", "right-three": "Carrito · girar a la derecha · tres dedos",
      "left-open": "Pala · subir", "left-point": "Pala · bajar", "left-two": "Pala · mover a la izquierda",
      "left-three": "Pala · mover a la derecha", "left-pinky": "Activar modo",
      "left-sound-off": "Apagar sonido", "right-pinch": "Encender sonido",
      "right-pinky": "Encender LED", "right-led-off": "Apagar LED", stop: "DETENER · ambos puños" })[key] ?? "Gesto no asignado";
  }
}

export function suggestCommandId(key, commands) {
  const acceptedNames = COMMAND_NAMES_BY_GESTURE[key]?.names;
  if (!acceptedNames) return "";
  const accepted = new Set(acceptedNames.map(normalizeCommandName));
  return commands.find((command) => accepted.has(normalizeCommandName(command.nombre)))?.id_comando ?? "";
}

export function outputStateForGesture(key) {
  return COMMAND_NAMES_BY_GESTURE[key]?.outputState;
}

export function gestureBindingsForCommand(command) {
  const name = normalizeCommandName(command?.nombre);
  if (name === "DETENER" || name === "STOP") return [{ key: "stop", hand: "both", label: "Ambos puños · DETENER" }];
  return Object.entries(COMMAND_NAMES_BY_GESTURE)
    .filter(([, binding]) => binding.names.some((candidate) => normalizeCommandName(candidate) === name))
    .map(([key, binding]) => ({ key, hand: key.startsWith("left-") ? "left" : "right",
      outputState: binding.outputState, label: ({ "right-open": "Palma derecha abierta · avanzar",
        "right-point": "Índice derecho · retroceder", "right-two": "Dos dedos derechos · girar a la izquierda",
        "right-three": "Tres dedos derechos · girar a la derecha", "left-open": "Palma izquierda abierta · subir pala",
        "left-point": "Índice izquierdo · bajar pala", "left-two": "Dos dedos izquierdos · pala a la izquierda",
        "left-three": "Tres dedos izquierdos · pala a la derecha", "left-sound-off": "Puño izquierdo · apagar sonido",
        "right-pinch": "Pinza derecha · encender sonido", "right-pinky": "Meñique derecho · encender LED",
        "right-led-off": "Puño derecho · apagar LED" })[key] ?? key }));
}

export function findStopCommand(commands) {
  return commands.find((command) => /(^|_)DETENER($|_)|(^|_)STOP($|_)/.test(normalizeCommandName(command.nombre))) ?? null;
}
