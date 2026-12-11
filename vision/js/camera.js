export class Camera {
  constructor(video) { this.video = video; this.stream = null; }
  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("El navegador no ofrece cámara en este origen. Usa HTTPS o localhost.");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    } catch (error) {
      const messages = {
        NotAllowedError: "Permiso de cámara denegado. Autorízalo en los permisos del sitio y vuelve a intentar.",
        SecurityError: "El navegador bloqueó la cámara. Abre esta página en HTTPS o localhost y permite el acceso.",
        NotFoundError: "No se encontró una cámara disponible en este dispositivo.",
        NotReadableError: "La cámara está ocupada por otra aplicación o no puede abrirse.",
        OverconstrainedError: "La cámara no admite la resolución solicitada.",
      };
      throw new Error(messages[error?.name] ?? `No se pudo abrir la cámara (${error?.name ?? "error"}).`);
    }
    this.video.srcObject = this.stream;
    await new Promise((resolve, reject) => {
      if (this.video.readyState >= HTMLMediaElement.HAVE_METADATA) return resolve();
      this.video.addEventListener("loadedmetadata", resolve, { once: true });
      this.video.addEventListener("error", () => reject(new Error("No se pudo cargar el video de la cámara.")), { once: true });
    });
    await this.video.play();
    return { width: this.video.videoWidth, height: this.video.videoHeight };
  }
  stop() {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.video.pause();
    this.video.srcObject = null;
  }
  get active() { return Boolean(this.stream?.getVideoTracks().some((track) => track.readyState === "live")); }
}
