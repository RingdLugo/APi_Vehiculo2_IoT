import { CONFIG } from "../config.js";

export class ApiClient {
  constructor() { this.token = null; this.user = null; }
  async request(path, { method = "GET", body, timeoutMs = CONFIG.requestTimeoutMs } = {}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(new URL(path, `${CONFIG.apiBaseUrl}/`), {
        method, mode: "cors", cache: "no-store", signal: controller.signal,
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const raw = await response.text(); let data = null;
      if (raw) { try { data = JSON.parse(raw); } catch { throw new Error("La API respondió con JSON inválido."); } }
      if (!response.ok) throw new Error(`${data?.detail ?? `HTTP ${response.status}`} (HTTP ${response.status})`);
      return { data, status: response.status };
    } catch (error) {
      if (error.name === "AbortError") throw new Error("La solicitud a AWS excedió el tiempo límite.");
      throw error;
    } finally { clearTimeout(timer); }
  }
  async login(correo, password) {
    const { data } = await this.request("/auth/token", { method: "POST", body: { correo, password } });
    if (typeof data?.access_token !== "string" || !data.access_token) throw new Error("AWS no devolvió access_token.");
    this.token = data.access_token;
    try { const user = await this.request("/auth/me"); this.user = user.data; return user.data; }
    catch (error) { this.logout(); throw error; }
  }
  logout() { this.token = null; this.user = null; }
  health() { return this.request(CONFIG.apiHealthPath, { timeoutMs: 5000 }); }
  vehicle(id) { return this.request(`/cuenta/vehiculos/${encodeURIComponent(id)}`); }
  commands(id) { return this.request(`/cuenta/vehiculos/${encodeURIComponent(id)}/comandos`); }
  sendMovement(vehicleId, commandId, outputState) {
    return this.request(`/cuenta/vehiculos/${encodeURIComponent(vehicleId)}/movimiento`, {
      method: "POST", body: { comando_id: Number(commandId), origen: CONFIG.commandOrigin, ...(typeof outputState === "boolean" ? { estado_salida: outputState } : {}) },
    });
  }
}
