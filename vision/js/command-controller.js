import { CONFIG } from "../config.js?v=6";

/** Estabiliza candidatos y detecta pérdida; no conoce REST, DOM ni estado de armado. */
export class TemporalGestureFilter {
  constructor({ stableMs = CONFIG.stableGestureMs, lossMs = CONFIG.trackingLossMs, clock = () => performance.now() } = {}) {
    Object.assign(this, { stableMs, lossMs, clock }); this.reset();
  }
  update(frame, now = this.clock()) {
    if (frame?.bothFists || frame?.emergencyStop) {
      this.resetCandidate();
      this.lastSeenAt = now;
      return { key: "stop", stop: true, trackingLost: false, reason: frame?.reason };
    }
    if (frame?.conflict) {
      this.resetCandidate();
      if (frame.sensorHealthy || frame.hands?.length) this.lastSeenAt = now;
      return { key: null, stop: false, conflict: true, reason: frame.reason ?? "Conflicto de señal", trackingLost: this.isTrackingLost(now) };
    }
    // La calibración requiere ambas manos en Visión, o sensores completos en Movimiento.
    const hasSignal = Boolean(frame && !frame.ambiguous && (frame.sensorHealthy || frame.hands?.length));
    if (!hasSignal) {
      this.resetCandidate(); return { key: null, stop: false, trackingLost: this.isTrackingLost(now) };
    }
    this.lastSeenAt = now;
    if (!frame.key) { this.resetCandidate(); return { key: null, stop: false, neutral: true, trackingLost: false }; }
    if (frame.transient) {
      this.resetCandidate();
      return { key: frame.key, candidate: frame.key, stop: false, transient: true, trackingLost: false };
    }
    if (frame.key !== this.candidate) { this.candidate = frame.key; this.candidateSince = now; return { key: null, candidate: frame.key, stop: false, trackingLost: false }; }
    return { key: now - this.candidateSince >= this.stableMs ? frame.key : null, candidate: frame.key, stop: false, trackingLost: false };
  }
  isTrackingLost(now = this.clock()) { return this.lastSeenAt !== null && now - this.lastSeenAt > this.lossMs; }
  resetCandidate() { this.candidate = null; this.candidateSince = 0; }
  reset() { this.resetCandidate(); this.lastSeenAt = null; }
}

/** Arbitra y envía comandos a través de un adaptador inyectado; no depende del DOM. */
export class CommandController extends EventTarget {
  constructor({
    commandAdapter,
    getCommandId,
    getCommandState,
    getStopCommandId,
    getReady,
    stableMs = CONFIG.stableGestureMs,
    lossMs = CONFIG.trackingLossMs,
    cooldownMs = 0,
    disarmOnTrackingLoss = false,
    stopOnConflict = false,
    stopOnNeutral = false,
    neutralStableMs = CONFIG.neutralStopStableMs,
    clock = () => performance.now(),
  } = {}) {
    super();
    Object.assign(this, {
      commandAdapter,
      getCommandId,
      getCommandState,
      getStopCommandId,
      getReady,
      cooldownMs,
      disarmOnTrackingLoss,
      stopOnConflict,
      stopOnNeutral,
      neutralStableMs,
      clock,
    });
    this.filter = new TemporalGestureFilter({ stableMs, lossMs, clock });
    this.armed = false; this.lastSentKey = null; this.trackingLostStopSent = false; this.lastDispatchAt = -Infinity;
    this.hasActiveMovement = false; this.neutralSince = null; this.safeStopLatched = false; this.stopRequestPending = false;
    this.activeRequest = null; this.activePromise = null; this.generation = 0; this.watchdog = setInterval(() => this.#checkLoss(), 50);
  }
  start() {
    if (this.activeRequest) throw new Error("Espera a que termine la solicitud REST pendiente antes de rearmar.");
    if (!this.getReady()) throw new Error("Faltan condiciones de seguridad para habilitar el envío.");
    this.filter.reset(); this.armed = true; this.lastSentKey = null; this.trackingLostStopSent = false;
    this.hasActiveMovement = false; this.neutralSince = null; this.safeStopLatched = false;
    this.#emit("armed", "Envío habilitado con condiciones seguras.");
  }
  arm() { return this.start(); }
  stop(reason = "Control desarmado") { return this.disarm(reason); }
  async disarm(reason = "Control desarmado", { skipInFlight = false } = {}) {
    const wasArmed = this.armed;
    this.armed = false; this.filter.reset(); this.lastSentKey = null; this.trackingLostStopSent = false; this.generation += 1;
    this.hasActiveMovement = false; this.neutralSince = null;
    this.safeStopLatched = false;
    const inFlight = this.activePromise;
    this.activeRequest?.abort();
    this.#emit("disarmed", `${reason}. Las órdenes pendientes se invalidaron localmente; abortar Fetch no confirma su cancelación en el servidor.`);
    if (wasArmed) {
      // Invalida la transición activa y serializa STOP después de que REST resuelva la petición cancelada.
      if (inFlight && !skipInFlight) await inFlight.catch(() => {});
      await this.#sendStop(reason);
    }
  }
  update(frame, now = this.clock()) {
    const stable = this.filter.update(frame, now);
    if (stable.stop) {
      this.#emit("stop", stable.reason ? `${stable.reason}: DETENER inmediato.` : "DETENER inmediato.");
      void this.#requestStop(stable.reason ?? "DETENER prioritario");
      return;
    }
    if (stable.conflict) {
      this.neutralSince = null;
      if (this.armed && this.stopOnConflict) {
        if (!this.safeStopLatched) this.#emit("conflict", `${stable.reason} · se envía DETENER y el control permanece armado.`);
        void this.#requestStop(stable.reason ?? "Conflicto de sensores");
      } else {
        this.lastSentKey = null;
      }
      return;
    }
    if (stable.trackingLost) { this.neutralSince = null; this.#handleTrackingLoss(); return; }
    this.safeStopLatched = false;
    this.trackingLostStopSent = false;
    if (stable.neutral) {
      this.lastSentKey = null;
      if (this.armed && this.stopOnNeutral && this.hasActiveMovement) {
        if (this.neutralSince === null) this.neutralSince = now;
        if (
          now - this.neutralSince >= this.neutralStableMs
          && !this.activeRequest
          && (this.cooldownMs <= 0 || now - this.lastDispatchAt >= this.cooldownMs)
        ) {
          this.hasActiveMovement = false;
          this.neutralSince = null;
          this.lastDispatchAt = now;
          void this.#sendStop("Regreso a posición neutral");
        }
      }
      return;
    }
    this.neutralSince = null;
    if (!this.armed || !stable.key || this.lastSentKey === stable.key || this.activeRequest) return;
    if (this.cooldownMs > 0 && now - this.lastDispatchAt < this.cooldownMs) return;
    const commandId = this.getCommandId(stable.key);
    if (!commandId) { this.#emit("unmapped", `Entrada ${stable.key} sin comando asignado.`); this.lastSentKey = stable.key; return; }
    this.lastSentKey = stable.key;
    this.lastDispatchAt = now;
    this.hasActiveMovement = true;
    const pending = this.#send(commandId, stable.key, this.getCommandState?.(stable.key));
    this.activePromise = pending;
    void pending.finally(() => { if (this.activePromise === pending) this.activePromise = null; });
  }
  triggerTrackingLoss(reason = "Pérdida de sensores") {
    this.#handleTrackingLoss(reason);
  }
  async sendDiscrete(commandId, key, outputState) {
    if (!this.armed) throw new Error("Arma el control antes de enviar un comando táctil.");
    if (!this.getReady()) throw new Error("No se cumplen las condiciones de seguridad para enviar.");
    if (this.activeRequest) throw new Error("Espera a que termine la solicitud actual antes de enviar otra.");
    const pending = this.#send(commandId, key, outputState);
    this.activePromise = pending;
    try { await pending; }
    finally { if (this.activePromise === pending) this.activePromise = null; }
  }
  observe(frame, now) { return this.update(frame, now); }
  resetTracking() { this.filter.reset(); }
  destroy() { clearInterval(this.watchdog); this.activeRequest?.abort(); }
  async #send(commandId, key, outputState) {
    const generation = this.generation; const controller = new AbortController(); this.activeRequest = controller;
    const command = { commandId: Number(commandId), gesture: key, ...(typeof outputState === "boolean" ? { outputState } : {}), vehicleId: this.commandAdapter.getVehicleId(), requestedAt: new Date().toISOString() };
    this.#emit("sending", `REST enviando ${key} (comando ${commandId}).`, command);
    try { const result = await this.commandAdapter.send(commandId, controller.signal, outputState); if (generation === this.generation) this.#emit("accepted", `HTTP ${result.status} aceptado para ${key}. No confirma movimiento físico.`, { ...command, status: result.status, result: result.data }); }
    catch (error) { if (generation === this.generation && error.name !== "AbortError") { this.#emit("error", `REST falló: ${error.message}`); void this.disarm("Error REST · salida desarmada", { skipInFlight: true }); } }
    finally { if (this.activeRequest === controller) this.activeRequest = null; }
  }
  async #sendStop(reason) {
    const stopId = this.getStopCommandId();
    if (!stopId || !this.getReady({ stop: true })) return;
    const generation = this.generation;
    const controller = new AbortController(); this.activeRequest = controller;
    const request = { commandId: Number(stopId), vehicleId: this.commandAdapter.getVehicleId(), gesture: "stop", requestedAt: new Date().toISOString() };
    this.#emit("stopping", `Enviando DETENER por: ${reason}.`, request);
    const pending = this.commandAdapter.send(stopId, controller.signal); this.activePromise = pending;
    try { const result = await pending; if (generation === this.generation) this.#emit("stop-accepted", `HTTP ${result.status} aceptado para DETENER; ejecución física no verificada.`, { ...request, status: result.status }); }
    catch (error) { if (generation === this.generation && error.name !== "AbortError") this.#emit("error", `No se confirmó DETENER: ${error.message}`); }
    finally { if (this.activeRequest === controller) this.activeRequest = null; if (this.activePromise === pending) this.activePromise = null; }
  }
  #checkLoss(now) { if (this.armed && this.filter.isTrackingLost(now)) this.#handleTrackingLoss(); }
  #handleTrackingLoss(reason = "Seguimiento perdido") {
    if (!this.armed || this.trackingLostStopSent) return;
    if (this.disarmOnTrackingLoss) {
      this.#emit("tracking-lost", `${reason} · enviando DETENER y desarmando control.`);
      void this.stop(reason);
      return;
    }
    this.trackingLostStopSent = true;
    this.lastSentKey = null;
    this.#emit("tracking-lost", "Seguimiento perdido · enviando DETENER; el control sigue armado.");
    void this.#requestStop(reason);
  }
  async #requestStop(reason) {
    if (this.stopRequestPending || this.safeStopLatched || !this.armed) return;
    this.stopRequestPending = true;
    this.safeStopLatched = true;
    this.lastSentKey = null;
    this.hasActiveMovement = false;
    this.neutralSince = null;
    try {
      const inFlight = this.activePromise;
      if (inFlight) await inFlight.catch(() => {});
      if (this.armed) await this.#sendStop(reason);
    } finally {
      this.stopRequestPending = false;
    }
  }
  #emit(state, message, detail = null) { this.dispatchEvent(new CustomEvent("state", { detail: { state, message, extra: detail } })); }
}
