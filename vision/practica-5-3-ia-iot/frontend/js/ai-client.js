import { CONFIG } from "../config.js";

export class AiClient {
  constructor() { this.baseUrl = CONFIG.voiceApiBaseUrl.replace(/\/$/, ""); }
  async health() {
    if (!this.baseUrl) throw new Error("Configura la URL HTTPS del servicio de voz en frontend/js/config.js.");
    const response = await fetch(`${this.baseUrl}/health`, { cache: "no-store" });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.detail ?? `IA auxiliar HTTP ${response.status}`);
    return data;
  }
  async interpret(blob, durationMs, provider, token, vehicleId, externalSignal) {
    if (!this.baseUrl) throw new Error("Configura la URL HTTPS del servicio de voz en frontend/js/config.js.");
    if (!token) throw new Error("Inicia sesión para usar la interpretación de voz.");
    if (!(blob instanceof Blob) || !blob.size) throw new Error("La grabación está vacía.");
    if (blob.size > CONFIG.maxAudioBytes) throw new Error("El audio supera el máximo de 2 MB.");
    if (durationMs <= 0 || durationMs > CONFIG.maxAudioDurationMs) throw new Error("La grabación debe durar entre 1 y 8 segundos.");
    const ext = blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "mp4" : "webm";
    const form = new FormData(); form.append("audio", blob, `instruccion.${ext}`);
    form.append("provider", provider); form.append("duration_ms", String(durationMs)); form.append("vehicle_id", String(vehicleId));
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), CONFIG.aiRequestTimeoutMs);
    const abort = () => controller.abort();
    if (externalSignal?.aborted) abort(); else externalSignal?.addEventListener("abort", abort, { once: true });
    const started = performance.now();
    try {
      const response = await fetch(`${this.baseUrl}/voice/interpret`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal: controller.signal, cache: "no-store" });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.detail ?? `La API de IA respondió HTTP ${response.status}.`);
      return { ...data, latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Tiempo de espera agotado al interpretar el audio.");
      throw error;
    } finally { clearTimeout(timer); externalSignal?.removeEventListener("abort", abort); }
  }
  async interpretText(transcript, provider, token, vehicleId, externalSignal) {
    if (!this.baseUrl) throw new Error("Configura la URL HTTPS del servicio de voz en frontend/js/config.js.");
    if (!token) throw new Error("Inicia sesión para usar la interpretación continua.");
    const form = new FormData(); form.append("transcript", String(transcript).slice(0, 300));
    form.append("provider", provider); form.append("vehicle_id", String(vehicleId));
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), CONFIG.aiRequestTimeoutMs);
    const abort = () => controller.abort();
    if (externalSignal?.aborted) abort(); else externalSignal?.addEventListener("abort", abort, { once: true });
    const started = performance.now();
    try {
      const response = await fetch(`${this.baseUrl}/voice/interpret-text`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form,
        signal: controller.signal, cache: "no-store",
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.detail ?? `La API de IA respondió HTTP ${response.status}.`);
      return { ...data, latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Se canceló o venció la interpretación de la instrucción.");
      throw error;
    } finally { clearTimeout(timer); externalSignal?.removeEventListener("abort", abort); }
  }
}
