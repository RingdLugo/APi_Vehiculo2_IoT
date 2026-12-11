export class ContinuousSpeechListener extends EventTarget {
  constructor({ language = "es-MX" } = {}) {
    super();
    this.language = language;
    this.active = false;
    this.recognition = null;
    this.restartTimer = 0;
  }

  static get supported() {
    return Boolean(globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition);
  }

  start() {
    if (!ContinuousSpeechListener.supported) {
      throw new Error("Este navegador no ofrece escucha continua. Abre Visión en Google Chrome o Microsoft Edge para usar Grabar por voz.");
    }
    if (this.active) return;
    const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
    this.active = true;
    this.recognition = new Recognition();
    this.recognition.lang = this.language;
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.maxAlternatives = 1;
    this.recognition.onresult = (event) => {
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const transcript = String(result[0]?.transcript ?? "").trim();
        if (!transcript) continue;
        this.dispatchEvent(new CustomEvent(result.isFinal ? "transcript" : "interim", { detail: { transcript } }));
      }
    };
    this.recognition.onerror = (event) => {
      const recoverable = ["no-speech", "network", "aborted"].includes(event.error);
      this.dispatchEvent(new CustomEvent("error", { detail: { code: event.error, recoverable } }));
      if (!recoverable) this.stop();
    };
    this.recognition.onend = () => {
      if (!this.active) return;
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (!this.active) return;
        try { this.recognition.start(); }
        catch (error) {
          if (error.name !== "InvalidStateError") this.dispatchEvent(new CustomEvent("error", { detail: { code: "restart-failed", recoverable: false } }));
        }
      }, 250);
    };
    this.recognition.onstart = () => this.dispatchEvent(new Event("start"));
    try { this.recognition.start(); }
    catch (error) { this.active = false; this.recognition = null; throw error; }
  }

  stop() {
    this.active = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = 0;
    const recognition = this.recognition;
    this.recognition = null;
    if (recognition) {
      recognition.onend = null;
      recognition.onerror = null;
      try { recognition.stop(); } catch { /* El reconocimiento pudo cerrarse ya. */ }
    }
    this.dispatchEvent(new Event("stop"));
  }
}
