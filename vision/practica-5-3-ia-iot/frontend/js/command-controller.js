import { CONFIG } from "../config.js";

export class VoiceCommandController extends EventTarget {
  constructor({ api, getVehicleId, getCommands, getReady }) {
    super(); Object.assign(this, { api, getVehicleId, getCommands, getReady });
    this.armed = false; this.disarming = false; this.proposal = null; this.generation = 0; this.motionActive = false; this.pendingRequest = null;
  }
  arm() { if (!this.getReady()) throw new Error("Faltan sesión WSS, catálogo o confirmación de que el carrito está listo."); this.armed = true; this.#emit("armed", "Envío de voz habilitado; inicia escucha continua para aceptar órdenes seguidas."); }
  async disarm(reason = "Control desarmado", { sendStop = false } = {}) {
    this.armed = false; this.generation++; this.motionActive = false; this.cancelProposal(reason);
    if (!sendStop) { this.#emit("disarmed", reason); return; }
    this.disarming = true; this.#emit("disarming", reason);
    await this.stopDirect(reason);
  }
  setProposal(proposal, source = "voice") {
    this.cancelProposal("Se reemplazó una propuesta anterior.");
    const command = this.#findCommand(proposal?.codigo);
    if (proposal?.valido !== true || !command) throw new Error("La propuesta no corresponde a un comando activo del catálogo API.");
    if (Number(proposal.duracion_ms) < 500 || Number(proposal.duracion_ms) > 1000) throw new Error("La duración propuesta debe estar entre 500 y 1000 ms.");
    const now = Date.now(); this.proposal = Object.freeze({ ...proposal, commandId: Number(command.id_comando), commandName: command.nombre, expiresAt: now + CONFIG.proposalLifetimeMs, source });
    const generation = this.generation; const proposalRef = this.proposal;
    setTimeout(() => { if (generation === this.generation && this.proposal === proposalRef && Date.now() >= proposalRef.expiresAt) this.cancelProposal("La propuesta venció; vuelve a grabar."); }, CONFIG.proposalLifetimeMs + 25);
    this.#emit("proposal", "Propuesta vigente; confirma o cancela.", this.proposal); return this.proposal;
  }
  cancelProposal(reason = "Propuesta cancelada.") { if (!this.proposal) return; this.proposal = null; this.generation++; this.#emit("proposal-cancelled", reason); }
  async confirm({ localMode, outputState }) {
    const proposal = this.proposal;
    if (!proposal || Date.now() > proposal.expiresAt) { this.cancelProposal("La propuesta venció; no se envió."); throw new Error("La propuesta ya venció."); }
    if (localMode) { this.cancelProposal("Prueba local confirmada. No se envió REST."); this.#emit("local", `Prueba local: ${proposal.commandName} por ${proposal.duracion_ms} ms; no se envió REST.`); return { local: true }; }
    if (!this.armed || !this.getReady()) throw new Error("Habilita el envío y verifica que WSS siga conectado.");
    if (this.pendingRequest) throw new Error("La orden anterior aún se está enviando.");
    this.proposal = null; const generation = this.generation;
    this.#emit("sending", `Enviando ${proposal.commandName} por REST.`, proposal);
    const request = this.api.sendMovement(this.getVehicleId(), proposal.commandId, outputState); this.pendingRequest = request;
    let result;
    try { result = await request; } finally { if (this.pendingRequest === request) this.pendingRequest = null; }
    if (!this.armed || generation !== this.generation) return { ignored: true };
    this.#emit("accepted", `HTTP ${result.status} aceptado para ${proposal.commandName}; no confirma movimiento físico.`, { ...proposal, status: result.status });
    this.motionActive = true;
    return result;
  }
  async stopDirect(reason = "DETENER solicitado") {
    this.motionActive = false; this.cancelProposal(reason);
    const stop = this.#findCommand("DETENER");
    if (!stop || !this.api.token) { this.armed = false; this.disarming = false; this.#emit("stop-unavailable", "DETENER local; inicia sesión y carga el catálogo para enviar REST."); this.#emit("disarmed", reason); return null; }
    this.armed = false; this.disarming = true; this.generation++;
    this.#emit("stopping", `DETENER directo · ${reason}.`);
    await this.pendingRequest?.catch(() => {});
    try { return await this.#sendStop(stop); }
    finally { this.disarming = false; this.#emit("disarmed", reason); }
  }
  async #sendStop(stop) {
    try {
      const result = await this.api.sendMovement(this.getVehicleId(), Number(stop.id_comando));
      this.#emit("stop-accepted", `HTTP ${result.status} aceptado para DETENER; ejecución física no verificada.`, { status: result.status, commandName: stop.nombre });
      return result;
    } catch (error) { this.#emit("error", `No se confirmó DETENER: ${error.message}`); throw error; }
  }
  #findCommand(name) { const target = String(name ?? "").trim().toUpperCase(); return this.getCommands().find((item) => String(item.nombre).trim().toUpperCase() === target); }
  #emit(state, message, detail = null) { this.dispatchEvent(new CustomEvent("state", { detail: { state, message, extra: detail } })); }
}
