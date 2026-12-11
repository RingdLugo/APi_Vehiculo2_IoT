import { CONFIG } from "../config.js?v=6";

export class ApiError extends Error {
  constructor(message, status = 0) { super(message); this.name = "ApiError"; this.status = status; }
}

/** Cliente REST del contrato existente. El token vive solo en memoria. */
export class ApiClient {
  constructor({ baseUrl = CONFIG.apiBaseUrl, fetcher = (...args) => globalThis.fetch(...args) } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.fetcher = fetcher;
    this.token = null;
    this.lastStatusCode = null;
  }

  async request(path, { method = "GET", body, signal, auth = true, timeoutMs = CONFIG.requestTimeoutMs, withStatus = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("La solicitud REST excedió el tiempo límite.", "TimeoutError")), timeoutMs);
    const abort = () => controller.abort(signal?.reason ?? new DOMException("Solicitud cancelada.", "AbortError"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.fetcher(new URL(path, `${this.baseUrl}/`), {
        method,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(auth && this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        mode: "cors",
        cache: "no-store",
      });
      this.lastStatusCode = response.status;
      const raw = await response.text();
      let data = null;
      if (raw) {
        try { data = JSON.parse(raw); }
        catch { throw new ApiError("La API devolvió una respuesta que no es JSON válido.", response.status); }
      } else if (response.status !== 204 && response.headers?.get?.("content-type")?.includes("application/json")) {
        throw new ApiError("La API indicó JSON, pero la respuesta llegó vacía.", response.status);
      }
      if (!response.ok) {
        const detail = typeof data?.detail === "string" ? data.detail : `La API respondió HTTP ${response.status}.`;
        throw new ApiError(`${detail} (HTTP ${response.status})`, response.status);
      }
      return withStatus ? { data, status: response.status } : data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (controller.signal.reason?.name === "TimeoutError" || error?.name === "TimeoutError")
        throw new ApiError("La solicitud REST excedió el tiempo límite. El servidor podría haber recibido la orden; su resultado es incierto.");
      if (signal?.aborted || error?.name === "AbortError")
        throw new ApiError("La espera REST se canceló en el navegador. Esto no confirma la cancelación de una orden ya recibida por el servidor.");
      const origin = typeof location !== "undefined" ? location.origin : "este origen";
      const url = new URL(path, `${this.baseUrl}/`).toString();
      const browserCause = [error?.name, error?.message].filter(Boolean).join(": ") || "causa no expuesta por el navegador";
      console.error("[Visión IoT] Falló la solicitud REST", { url, origin, cause: error });
      throw new ApiError(`El navegador no pudo completar ${method} ${url} desde ${origin}. Causa reportada: ${browserCause}. Revisa la solicitud en Red (health para conexión; OPTIONS/POST para otros endpoints).`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async login(correo, password) {
    const data = await this.request("/auth/token", { method: "POST", body: { correo, password }, auth: false });
    if (typeof data?.access_token !== "string" || !data.access_token) throw new ApiError("La API no entregó un access_token válido.");
    this.token = data.access_token;
    try { return await this.request("/auth/me"); }
    catch (error) { this.token = null; throw error; }
  }

  logout() { this.token = null; }

  async health() {
    return this.request(CONFIG.apiHealthPath, { auth: false, timeoutMs: 5000 });
  }

  async getVehicle(vehicleId) {
    return this.request(`/cuenta/vehiculos/${encodeURIComponent(vehicleId)}`);
  }

  async getCommands(vehicleId) {
    const data = await this.request(`/cuenta/vehiculos/${encodeURIComponent(vehicleId)}/comandos`);
    if (!Array.isArray(data)) throw new ApiError("El catálogo de comandos no llegó como una lista.");
    return data.filter((command) => command && Number.isInteger(Number(command.id_comando))
      && Number.isFinite(Number(command.codigo)) && typeof command.nombre === "string"
      && (command.activo === undefined || command.activo === true || Number(command.activo) === 1));
  }

  /** Consulta el endpoint real del catálogo; sin sesión, el backend puede responder 401. */
  async getCommandsForDisplay(vehicleId) {
    const data = await this.request(`/comandos/vehiculo/${encodeURIComponent(vehicleId)}`);
    if (!Array.isArray(data)) throw new ApiError("El catálogo de movimientos no llegó como una lista.");
    return data.filter((command) => command && Number.isInteger(Number(command.id_comando))
      && Number.isFinite(Number(command.codigo)) && typeof command.nombre === "string"
      && (command.activo === undefined || command.activo === true || Number(command.activo) === 1));
  }

  sendMovement(vehicleId, commandId, signal, outputState, origen = CONFIG.movementOrigin) {
    return this.request(`/cuenta/vehiculos/${encodeURIComponent(vehicleId)}/movimiento`, {
      method: "POST", body: { comando_id: Number(commandId), origen,
        ...(typeof outputState === "boolean" ? { estado_salida: outputState } : {}) }, signal, withStatus: true,
    });
  }

  /** Adaptador fino para consumidores de comandos; conserva aquí un único contrato REST. */
  createCommandAdapter(getVehicleId) {
    if (typeof getVehicleId !== "function") throw new TypeError("El adaptador necesita una función que entregue el ID del vehículo.");
    return Object.freeze({ getVehicleId, send: (commandId, signal, outputState) => this.sendMovement(getVehicleId(), commandId, signal, outputState) });
  }
}
