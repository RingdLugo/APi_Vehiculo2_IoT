import { CONFIG } from "../config.js";

export class WsClient extends EventTarget {
  constructor() { super(); this.socket = null; this.connected = false; this.generation = 0; }
  get isOpen() { return this.connected && this.socket?.readyState === WebSocket.OPEN; }
  connect(vehicleId, token) {
    this.disconnect("Nueva conexión", true);
    if (!token) { this.#emit("offline", "Inicia sesión para WSS"); return; }
    const generation = ++this.generation; let socket;
    try { socket = new WebSocket(`${CONFIG.wsAccountUrl}/${encodeURIComponent(vehicleId)}`); }
    catch (error) { this.#emit("error", error.message); return; }
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (generation !== this.generation) return;
      socket.send(JSON.stringify({ access_token: token })); this.#emit("checking", "Autorizando WSS…");
    });
    socket.addEventListener("message", async (event) => {
      if (generation !== this.generation) return;
      const raw = typeof event.data === "string" ? event.data : await event.data.text();
      let payload = null; try { payload = JSON.parse(raw); } catch { /* se conserva el texto sin tratarlo como orden */ }
      if (payload?.tipo === "conexion_establecida") { this.connected = true; this.#emit("online", "Sesión WSS autorizada"); }
      this.dispatchEvent(new CustomEvent("message", { detail: { payload, raw, receivedAt: new Date().toISOString() } }));
    });
    socket.addEventListener("error", () => { if (generation === this.generation) this.#emit("error", "Error de conexión WSS"); });
    socket.addEventListener("close", (event) => { if (generation === this.generation) { this.connected = false; this.#emit("offline", `WSS cerrado (${event.code})`); } });
    this.#emit("checking", "Conectando WSS…");
  }
  disconnect(reason = "Desconectado", silent = false) {
    this.generation++; this.connected = false; const socket = this.socket; this.socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, reason.slice(0, 100));
    if (!silent) this.#emit("offline", reason);
  }
  #emit(state, message) { this.dispatchEvent(new CustomEvent("state", { detail: { state, message } })); }
}
