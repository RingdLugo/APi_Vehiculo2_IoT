// Configuración pública: nunca pongas aquí contraseñas, tokens ni claves de IA.
export const CONFIG = Object.freeze({
  apiBaseUrl: "https://iotalis.duckdns.org",
  apiHealthPath: "/health",
  wsAccountUrl: "wss://iotalis.duckdns.org/ws/cuenta/vehiculo",
  voiceApiBaseUrl: ["localhost", "127.0.0.1"].includes(globalThis.location?.hostname)
    ? "http://127.0.0.1:8001" : "https://iotalis.duckdns.org/voice-ai",
  defaultVehicleId: 1,
  requestTimeoutMs: 10000,
  aiRequestTimeoutMs: 30000,
  proposalLifetimeMs: 20000,
  maxAudioBytes: 2 * 1024 * 1024,
  maxAudioDurationMs: 8000,
  // El backend de la práctica solo tiene confirmado el origen WEB_CV.
  commandOrigin: "WEB_CV",
});
