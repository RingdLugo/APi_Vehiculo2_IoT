import { CONFIG } from "../config.js?v=6";

/** Detecta soporte del navegador para sensores de orientación y movimiento. */
export function checkMotionSupport(env = globalThis) {
  const hostname = env?.location?.hostname ?? "";
  const secure = Boolean(env?.isSecureContext || ["localhost", "127.0.0.1", "::1"].includes(hostname));
  const hasOrientation = typeof env?.DeviceOrientationEvent !== "undefined";
  const hasMotion = typeof env?.DeviceMotionEvent !== "undefined";
  const requiresPermission = typeof env?.DeviceMotionEvent?.requestPermission === "function"
    || typeof env?.DeviceOrientationEvent?.requestPermission === "function";
  return {
    secure,
    hasOrientation,
    hasMotion,
    requiresPermission,
    supported: secure && hasOrientation,
  };
}

function finiteTriple(source, keys = ["x", "y", "z"]) {
  if (!source) return null;
  const values = keys.map((key) => source[key]);
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
}

/** Normaliza eventos DeviceOrientationEvent y DeviceMotionEvent con vigilancia de pérdida. */
export class PhoneSensors extends EventTarget {
  constructor({
    lossMs = CONFIG.sensorLossMs,
    startupGraceMs = CONFIG.sensorStartupGraceMs,
    clock = () => performance.now(),
    target = globalThis,
  } = {}) {
    super();
    this.lossMs = lossMs;
    this.startupGraceMs = startupGraceMs;
    this.clock = clock;
    this.target = target;
    this.active = false;
    this.startedAt = 0;
    this.lastOrientation = null;
    this.lastMotion = null;
    this.lastOrientationAt = null;
    this.lastMotionAt = null;
    this.lastValidAt = null;
    this.sampleCount = 0;
    this.lostReported = false;
    this.watchdog = 0;
  }

  async start() {
    if (this.active) return;
    const support = checkMotionSupport(this.target);
    if (!support.secure) {
      throw new Error("Se requiere HTTPS o localhost para acceder a los sensores del teléfono.");
    }
    if (!support.supported) {
      throw new Error("Este navegador no expone DeviceOrientation para leer la posición del teléfono.");
    }

    this.#emitState("checking", "Solicitando acceso a la orientación del teléfono…");
    try {
      if (typeof this.target.DeviceOrientationEvent?.requestPermission === "function") {
        const res = await this.target.DeviceOrientationEvent.requestPermission();
        if (res !== "granted") throw new Error("Permiso de orientación denegado.");
      }
    } catch (error) {
      const msg = error?.message || "No se otorgó permiso para leer los sensores.";
      this.#emitState("error", msg);
      throw new Error(msg);
    }

    let motionPermission = "available";
    try {
      if (typeof this.target.DeviceMotionEvent?.requestPermission === "function") {
        const res = await this.target.DeviceMotionEvent.requestPermission();
        motionPermission = res === "granted" ? "granted" : "denied";
      }
    } catch {
      motionPermission = "denied";
    }

    this.active = true;
    this.startedAt = this.clock();
    this.lastOrientation = null;
    this.lastMotion = null;
    this.lastOrientationAt = null;
    this.lastMotionAt = null;
    this.lastValidAt = null;
    this.sampleCount = 0;
    this.lostReported = false;

    this.target.addEventListener("deviceorientation", this.#onOrientation);
    this.target.addEventListener("devicemotion", this.#onMotion);
    this.watchdog = setInterval(() => this.#checkWatchdog(), 80);
    this.#emitState("checking", motionPermission === "denied"
      ? "Orientación activa; aceleración no autorizada. Los movimientos por inclinación siguen disponibles."
      : "Esperando orientación del teléfono…");
  }

  stop(reason = "Sensores detenidos") {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = 0;
    }
    if (this.target?.removeEventListener) {
      this.target.removeEventListener("deviceorientation", this.#onOrientation);
      this.target.removeEventListener("devicemotion", this.#onMotion);
    }
    this.active = false;
    this.lostReported = false;
    this.#emitState("offline", reason);
  }

  destroy() {
    this.stop("Sensores cerrados");
  }

  #onOrientation = (event) => {
    if (!this.active) return;
    const beta = typeof event?.beta === "number" && Number.isFinite(event.beta) ? event.beta : null;
    const gamma = typeof event?.gamma === "number" && Number.isFinite(event.gamma) ? event.gamma : null;
    const alpha = typeof event?.alpha === "number" && Number.isFinite(event.alpha) ? event.alpha : null;
    if (beta === null || gamma === null) return;

    const now = this.clock();
    const wasOnline = this.lastValidAt !== null && !this.lostReported;
    this.lastOrientation = { alpha, beta, gamma, absolute: Boolean(event.absolute) };
    this.lastOrientationAt = now;
    this.lastValidAt = now;
    this.sampleCount += 1;
    this.lostReported = false;
    if (!wasOnline) this.#emitState("online", "Lecturas activas · solo local");
    this.#emitReading(now);
  };

  #onMotion = (event) => {
    if (!this.active) return;
    const acceleration = finiteTriple(event?.acceleration);
    const accelerationIncludingGravity = finiteTriple(event?.accelerationIncludingGravity);
    const rotationRate = finiteTriple(event?.rotationRate, ["alpha", "beta", "gamma"]);
    if (!acceleration && !accelerationIncludingGravity) return;

    const now = this.clock();
    this.lastMotion = {
      acceleration,
      accelerationIncludingGravity,
      rotationRate,
      interval: typeof event?.interval === "number" && Number.isFinite(event.interval) ? event.interval : null,
    };
    this.lastMotionAt = now;
    this.sampleCount += 1;
    this.#emitReading(now);
  };

  #checkWatchdog() {
    if (!this.active) return;
    const now = this.clock();
    if (this.lastOrientationAt === null) {
      if (now - this.startedAt > this.startupGraceMs && !this.lostReported) {
        this.lostReported = true;
        const message = "Sin lecturas de orientación (usa un teléfono real con sensores activos).";
        this.#emitState("error", message);
        this.dispatchEvent(new CustomEvent("loss", { detail: { message, timestamp: now, reason: "no-initial-data" } }));
      }
      return;
    }
    const orientationStale = now - this.lastOrientationAt > this.lossMs;
    if (orientationStale && !this.lostReported) {
      this.lostReported = true;
      const message = `Pérdida de lecturas de orientación (> ${this.lossMs} ms).`;
      this.#emitState("error", message);
      this.dispatchEvent(new CustomEvent("loss", { detail: { message, timestamp: now, reason: "sensor-timeout" } }));
    }
  }

  #emitReading(now) {
    this.dispatchEvent(new CustomEvent("reading", {
      detail: {
        orientation: this.lastOrientation,
        motion: this.lastMotion,
        timestamp: now,
        sampleCount: this.sampleCount,
        orientationAgeMs: this.lastOrientationAt === null ? null : now - this.lastOrientationAt,
        motionAgeMs: this.lastMotionAt === null ? null : now - this.lastMotionAt,
        orientationHealthy: !this.lostReported && this.lastOrientation !== null,
        motionHealthy: this.lastMotion !== null && this.lastMotionAt !== null && now - this.lastMotionAt <= this.lossMs,
        sensorHealthy: !this.lostReported && this.lastOrientation !== null,
      },
    }));
  }

  #emitState(state, message) {
    this.dispatchEvent(new CustomEvent("state", { detail: { state, message } }));
  }
}
