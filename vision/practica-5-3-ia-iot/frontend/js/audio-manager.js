import { CONFIG } from "../config.js";

const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"];

export class AudioManager extends EventTarget {
  constructor({ onLevel = () => {} } = {}) {
    super(); this.onLevel = onLevel; this.stream = null; this.recorder = null; this.chunks = [];
    this.startedAt = 0; this.stopTimer = 0; this.animation = 0; this.context = null; this.cancelRequested = false;
  }
  get recording() { return this.recorder?.state === "recording"; }
  async start() {
    if (this.recording) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("Este navegador no permite grabar audio. Usa la prueba de texto en modo local.");
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const mimeType = MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) { this.#release(); throw new Error("No encontré un formato de grabación compatible en este navegador."); }
    this.chunks = [];
    try { this.recorder = new MediaRecorder(this.stream, { mimeType }); }
    catch (error) { this.#release(); throw new Error(`No se pudo iniciar la grabación: ${error.message}`); }
    this.recorder.addEventListener("dataavailable", (event) => { if (event.data?.size) this.chunks.push(event.data); });
    this.cancelRequested = false;
    this.recorder.addEventListener("stop", () => {
      if (this.cancelRequested) { this.cancelRequested = false; return; }
      this.#finish();
    });
    this.startedAt = performance.now();
    this.recorder.start(200);
    this.stopTimer = setTimeout(() => this.finish(), CONFIG.maxAudioDurationMs - 250);
    this.#startWaveform();
    this.dispatchEvent(new CustomEvent("state", { detail: { state: "recording" } }));
  }
  finish() { if (this.recording) this.recorder.stop(); }
  cancel() {
    clearTimeout(this.stopTimer); this.stopTimer = 0;
    if (this.recording) { this.cancelRequested = true; this.recorder.stop(); }
    this.chunks = []; this.#release();
    this.dispatchEvent(new CustomEvent("state", { detail: { state: "cancelled" } }));
  }
  #finish() {
    clearTimeout(this.stopTimer); this.stopTimer = 0;
    const durationMs = Math.max(0, Math.round(performance.now() - this.startedAt));
    const blob = this.chunks.length ? new Blob(this.chunks, { type: this.recorder.mimeType }) : null;
    this.chunks = []; this.#release();
    this.dispatchEvent(new CustomEvent("state", { detail: { state: "finished", blob, durationMs } }));
  }
  #startWaveform() {
    try {
      this.context = new AudioContext(); const source = this.context.createMediaStreamSource(this.stream);
      const analyser = this.context.createAnalyser(); analyser.fftSize = 512; source.connect(analyser);
      const values = new Uint8Array(analyser.frequencyBinCount);
      const draw = () => {
        analyser.getByteTimeDomainData(values);
        let sum = 0; for (const value of values) sum += ((value - 128) / 128) ** 2;
        this.onLevel(Math.sqrt(sum / values.length));
        if (this.recording) this.animation = requestAnimationFrame(draw);
      };
      draw();
    } catch { this.onLevel(0); }
  }
  #release() {
    cancelAnimationFrame(this.animation); this.animation = 0;
    if (this.context && this.context.state !== "closed") void this.context.close(); this.context = null;
    this.stream?.getTracks().forEach((track) => track.stop()); this.stream = null; this.recorder = null;
  }
}
