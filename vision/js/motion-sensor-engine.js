import { CONFIG } from "../config.js?v=6";
import { normalizeCommandName } from "./gesture-engine.js";

/** Ocho movimientos interpretados por sensores; la posición neutral corresponde a DETENER. */
export const MOTION_KEYS = Object.freeze([
  "tilt-forward",
  "tilt-back",
  "tilt-left",
  "tilt-right",
  "rotate-left",
  "rotate-right",
  "tilt-pala-up",
  "tilt-pala-down",
]);

/** Acciones del catálogo disponibles desde la pestaña sensorial: 8 IMU + 3 táctiles. */
export const SENSOR_COMMAND_KEYS = Object.freeze([
  ...MOTION_KEYS,
  "touch-sound",
  "touch-mode",
  "touch-led",
]);

/** Mapeo exacto a los comandos reales del catálogo de la excavadora IoT. */
export const COMMAND_NAMES_BY_MOTION = Object.freeze({
  "tilt-forward": Object.freeze({ names: ["AVANZAR"] }),
  "tilt-back": Object.freeze({ names: ["RETROCEDER"] }),
  "tilt-left": Object.freeze({ names: ["GIRAR_IZQUIERDA"] }),
  "tilt-right": Object.freeze({ names: ["GIRAR_DERECHA"] }),
  "rotate-left": Object.freeze({ names: ["PALA_IZQUIERDA"] }),
  "rotate-right": Object.freeze({ names: ["PALA_DERECHA"] }),
  "tilt-pala-up": Object.freeze({ names: ["SUBIR_PALA"] }),
  "tilt-pala-down": Object.freeze({ names: ["BAJAR_PALA"] }),
  "touch-sound": Object.freeze({ names: ["ACTIVAR_SONIDO"] }),
  "touch-mode": Object.freeze({ names: ["ACTIVAR_MODO"] }),
  "touch-led": Object.freeze({ names: ["ENCENDER_LED"] }),
});

const MOTION_LABELS = Object.freeze({
  "tilt-forward": "Inclinar adelante (β) → Avanzar",
  "tilt-back": "Inclinar atrás (β) → Retroceder",
  "tilt-left": "Inclinar izquierda (γ) → Girar orugas izquierda",
  "tilt-right": "Inclinar derecha (γ) → Girar orugas derecha",
  "rotate-left": "Inclinar más a la izquierda (γ) → Girar cabina izquierda",
  "rotate-right": "Inclinar más a la derecha (γ) → Girar cabina derecha",
  "tilt-pala-up": "Inclinar más hacia adelante (β) → Subir pala",
  "tilt-pala-down": "Inclinar más hacia atrás (β) → Bajar pala",
  "touch-sound": "Control táctil → Activar / apagar sonido",
  "touch-mode": "Control táctil → Activar modo",
  "touch-led": "Control táctil → Encender / apagar LED",
  stop: "Posición neutral / DETENER",
});

/** Envuelve diferencias angulares al rango [-180, 180) para manejar saltos 359°↔0°. */
export function wrapAngle180(degrees) {
  if (!Number.isFinite(degrees)) return 0;
  return ((degrees + 180) % 360 + 360) % 360 - 180;
}

/** Obtiene aceleración lineal preferente o compensada con la línea base calibrada de gravedad. */
export function extractLinearAcceleration(motion, gravityBaseline = null) {
  const lin = motion?.acceleration;
  if (lin && [lin.x, lin.y, lin.z].every(Number.isFinite)) {
    return {
      x: lin.x,
      y: lin.y,
      z: lin.z,
      magnitude: Math.hypot(lin.x, lin.y, lin.z),
      source: "linear",
    };
  }
  const withG = motion?.accelerationIncludingGravity;
  if (withG && [withG.x, withG.y, withG.z].every(Number.isFinite)) {
    const base = gravityBaseline ?? { x: 0, y: 0, z: 9.81 };
    // Algunos navegadores iOS invierten el signo de accelerationIncludingGravity respecto a +Z arriba.
    const sign = base.z < -4 ? -1 : 1;
    const x = (withG.x - base.x) * sign;
    const y = (withG.y - base.y) * sign;
    const z = (withG.z - base.z) * sign;
    return {
      x,
      y,
      z,
      magnitude: Math.hypot(x, y, z),
      source: "gravity-compensated",
    };
  }
  return null;
}

/** Proyecta la aceleración lineal sobre el eje vertical del mundo según la postura calibrada. */
export function computeVerticalAcceleration(linearAccel, calibration) {
  if (!linearAccel || !calibration) return 0;
  const betaRad = ((calibration.beta ?? 0) * Math.PI) / 180;
  const gammaRad = ((calibration.gamma ?? 0) * Math.PI) / 180;
  const ux = -Math.cos(betaRad) * Math.sin(gammaRad);
  const uy = Math.sin(betaRad);
  const uz = Math.cos(betaRad) * Math.cos(gammaRad);
  return ux * linearAccel.x + uy * linearAccel.y + uz * linearAccel.z;
}

/** Calcula variaciones relativas de orientación respecto a la postura neutra calibrada. */
export function computeOrientationDeltas(orientation, calibration) {
  if (!orientation || !calibration) return null;
  const beta = orientation.beta;
  const gamma = orientation.gamma;
  if (!Number.isFinite(beta) || !Number.isFinite(gamma)) return null;
  const yawAvailable = Number.isFinite(orientation.alpha) && Number.isFinite(calibration.alpha);
  return {
    deltaAlpha: yawAvailable ? wrapAngle180(orientation.alpha - calibration.alpha) : 0,
    deltaBeta: wrapAngle180(beta - calibration.beta),
    deltaGamma: wrapAngle180(gamma - calibration.gamma),
    yawAvailable,
  };
}

/** Clasifica ocho movimientos con inclinaciones y zonas de liberación para evitar cambios accidentales. */
export function interpretMotionPose({ deltas, config = CONFIG, previousMotion = null } = {}) {
  if (!deltas) return { motion: null, conflict: false, reason: "Sin deltas de orientación" };
  const pitchOn = config.tiltForwardThresholdDeg ?? CONFIG.tiltForwardThresholdDeg;
  const backOn = config.tiltBackThresholdDeg ?? CONFIG.tiltBackThresholdDeg;
  const palaOn = config.tiltPalaThresholdDeg ?? CONFIG.tiltPalaThresholdDeg;
  const palaRelease = config.tiltPalaReleaseDeg ?? CONFIG.tiltPalaReleaseDeg;
  const cabinaOn = config.tiltCabinaThresholdDeg ?? CONFIG.tiltCabinaThresholdDeg;
  const cabinaRelease = config.tiltCabinaReleaseDeg ?? CONFIG.tiltCabinaReleaseDeg;
  const sideOn = config.tiltSideThresholdDeg ?? CONFIG.tiltSideThresholdDeg;
  const tiltOff = config.tiltNeutralDeadzoneDeg ?? CONFIG.tiltNeutralDeadzoneDeg;
  const margin = config.tiltAxisDominanceMarginDeg ?? CONFIG.tiltAxisDominanceMarginDeg;

  const prevIsPitch = ["tilt-forward", "tilt-back", "tilt-pala-up", "tilt-pala-down"].includes(previousMotion);
  const prevIsRoll = ["tilt-left", "tilt-right", "rotate-left", "rotate-right"].includes(previousMotion);

  const forwardThresh = previousMotion === "tilt-forward" ? tiltOff : pitchOn;
  const backThresh = previousMotion === "tilt-back" ? tiltOff : backOn;

  const pitchCandidate = deltas.deltaBeta <= -palaOn ? "tilt-pala-up"
    : deltas.deltaBeta >= palaOn ? "tilt-pala-down"
      : previousMotion === "tilt-pala-up" && deltas.deltaBeta < -palaRelease ? "tilt-pala-up"
        : previousMotion === "tilt-pala-down" && deltas.deltaBeta > palaRelease ? "tilt-pala-down"
          : deltas.deltaBeta <= -forwardThresh ? "tilt-forward"
            : deltas.deltaBeta >= backThresh ? "tilt-back" : null;
  const rollCandidate = deltas.deltaGamma <= -cabinaOn ? "rotate-left"
    : deltas.deltaGamma >= cabinaOn ? "rotate-right"
      : previousMotion === "rotate-left" && deltas.deltaGamma < -cabinaRelease ? "rotate-left"
        : previousMotion === "rotate-right" && deltas.deltaGamma > cabinaRelease ? "rotate-right"
          : deltas.deltaGamma <= -(previousMotion === "tilt-left" ? tiltOff : sideOn) ? "tilt-left"
            : deltas.deltaGamma >= (previousMotion === "tilt-right" ? tiltOff : sideOn) ? "tilt-right" : null;

  if (pitchCandidate && rollCandidate) {
    const absPitch = Math.abs(deltas.deltaBeta);
    const absRoll = Math.abs(deltas.deltaGamma);
    if (Math.abs(absPitch - absRoll) < margin && !prevIsPitch && !prevIsRoll) {
      return { motion: null, conflict: true, reason: "Conflicto: inclinación diagonal ambigua" };
    }
    if (Math.abs(absPitch - absRoll) < margin * 0.5) {
      return { motion: null, conflict: true, reason: "Conflicto: inclinación simultánea en dos ejes" };
    }
    return {
      motion: absPitch > absRoll ? pitchCandidate : rollCandidate,
      conflict: false,
      reason: null,
    };
  }
  return {
    motion: pitchCandidate ?? rollCandidate ?? null,
    conflict: false,
    reason: null,
  };
}

/** Motor de interpretación sensorial (DeviceOrientation + DeviceMotion) para excavadora IoT. */
export class MotionSensorEngine {
  constructor(config = {}) {
    this.config = { ...CONFIG, ...config };
    this.calibration = null;
    this.previousMotion = null;
  }

  reset() {
    this.previousMotion = null;
  }

  calibrate(sample) {
    const ori = sample?.orientation;
    const mot = sample?.motion;
    if (!ori || !Number.isFinite(ori.beta) || !Number.isFinite(ori.gamma)) {
      return { ok: false, message: "Faltan lecturas válidas de orientación (β y γ) para calibrar." };
    }
    const withG = mot?.accelerationIncludingGravity;
    const hasGravity = withG && [withG.x, withG.y, withG.z].every(Number.isFinite);
    this.calibration = {
      alpha: Number.isFinite(ori.alpha) ? ori.alpha : null,
      beta: ori.beta,
      gamma: ori.gamma,
      gravityBaseline: hasGravity ? { x: withG.x, y: withG.y, z: withG.z } : null,
      calibratedAt: Date.now(),
    };
    this.reset();
    return {
      ok: true,
      message: Number.isFinite(ori.alpha)
        ? "Orientación α/β/γ calibrada; aceleración es solo una lectura adicional."
        : "Orientación β/γ calibrada; α no es necesaria para los movimientos.",
    };
  }

  detect(sample, now = performance.now()) {
    const sensorHealthy = Boolean(sample?.sensorHealthy && sample?.orientation);
    const linearAccel = sample?.motionHealthy === false
      ? null
      : extractLinearAcceleration(sample?.motion, this.calibration?.gravityBaseline);
    if (!sensorHealthy) {
      this.previousMotion = null;
      return {
        key: null,
        calibrated: Boolean(this.calibration),
        sensorHealthy: false,
        ambiguous: true,
        conflict: false,
        emergencyStop: false,
        transient: false,
        deltas: null,
        acceleration: linearAccel,
        verticalAccel: 0,
        orientation: sample?.orientation ?? null,
        label: "Sin lectura de orientación del teléfono",
        reason: "Se perdió la lectura de orientación",
      };
    }

    if (!this.calibration) {
      return {
        key: null,
        calibrated: false,
        sensorHealthy: true,
        ambiguous: false,
        conflict: false,
        emergencyStop: false,
        transient: false,
        deltas: null,
        acceleration: linearAccel,
        verticalAccel: 0,
        orientation: sample.orientation,
        label: "Calibración pendiente · sostén el teléfono neutro y pulsa Calibrar",
        reason: null,
      };
    }

    const deltas = computeOrientationDeltas(sample.orientation, this.calibration);
    const pose = interpretMotionPose({ deltas, config: this.config, previousMotion: this.previousMotion });
    const verticalAccel = linearAccel ? computeVerticalAcceleration(linearAccel, this.calibration) : 0;
    if (pose.conflict) {
      this.previousMotion = null;
      return {
        key: null,
        calibrated: true,
        sensorHealthy: true,
        ambiguous: true,
        conflict: true,
        emergencyStop: false,
        transient: false,
        deltas,
        acceleration: linearAccel,
        verticalAccel,
        orientation: sample.orientation,
        label: pose.reason,
        reason: pose.reason,
      };
    }

    this.previousMotion = pose.motion;
    const key = pose.motion ?? null;
    return {
      key,
      calibrated: true,
      sensorHealthy: true,
      ambiguous: false,
      conflict: false,
      emergencyStop: false,
      transient: false,
      deltas,
      acceleration: linearAccel,
      verticalAccel,
      orientation: sample.orientation,
      label: key ? this.label(key) : "Posición neutral · Detener",
      reason: null,
    };
  }

  label(key) {
    return MOTION_LABELS[key] ?? "Movimiento no asignado";
  }
}

export function suggestMotionCommandId(key, commands) {
  const acceptedNames = COMMAND_NAMES_BY_MOTION[key]?.names;
  if (!acceptedNames) return "";
  const accepted = new Set(acceptedNames.map(normalizeCommandName));
  return commands.find((command) => accepted.has(normalizeCommandName(command.nombre)))?.id_comando ?? "";
}

export function outputStateForMotionKey(key) {
  return COMMAND_NAMES_BY_MOTION[key]?.outputState;
}

export function motionBindingsForCommand(command) {
  const name = normalizeCommandName(command?.nombre);
  if (name === "DETENER" || name === "STOP") {
    return [{ key: "stop", label: "Regresar a posición neutral / botón · DETENER" }];
  }
  return Object.entries(COMMAND_NAMES_BY_MOTION)
    .filter(([, binding]) => binding.names.some((candidate) => normalizeCommandName(candidate) === name))
    .map(([key, binding]) => ({
      key,
      outputState: binding.outputState,
      label: MOTION_LABELS[key] ?? key,
    }));
}
