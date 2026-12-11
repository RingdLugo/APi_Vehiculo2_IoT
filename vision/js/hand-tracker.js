import { CONFIG } from "../config.js?v=6";
import { HAND_CONNECTIONS } from "./gesture-engine.js";

export class HandTracker {
  constructor({ video, canvas, onResult, onError }) {
    this.video = video; this.canvas = canvas; this.ctx = canvas.getContext("2d");
    this.onResult = onResult; this.onError = onError; this.landmarker = null;
    this.running = false; this.raf = 0; this.lastVideoTime = -1; this.lastRun = 0; this.lastTimestamp = 0;
    this.#syncCanvasSize();
  }

  async initialize() {
    if (this.landmarker) return;
    const { FilesetResolver, HandLandmarker } = await import(CONFIG.visionModuleUrl);
    const files = await FilesetResolver.forVisionTasks(CONFIG.visionWasmUrl);
    this.FilesetResolver = FilesetResolver; this.HandLandmarker = HandLandmarker; this.files = files;
    this.landmarker = await HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: CONFIG.handModelUrl, delegate: "GPU" },
      runningMode: "VIDEO", numHands: 2,
      minHandDetectionConfidence: 0.55, minHandPresenceConfidence: 0.55, minTrackingConfidence: 0.55,
    });
  }

  async initializeCpu() {
    if (!this.HandLandmarker) {
      const { FilesetResolver, HandLandmarker } = await import(CONFIG.visionModuleUrl);
      this.files = await FilesetResolver.forVisionTasks(CONFIG.visionWasmUrl); this.HandLandmarker = HandLandmarker;
    }
    this.landmarker?.close();
    this.landmarker = await this.HandLandmarker.createFromOptions(this.files, {
      baseOptions: { modelAssetPath: CONFIG.handModelUrl, delegate: "CPU" },
      runningMode: "VIDEO", numHands: 2,
      minHandDetectionConfidence: 0.55, minHandPresenceConfidence: 0.55, minTrackingConfidence: 0.55,
    });
  }

  start() { if (!this.landmarker) throw new Error("El detector todavía no está preparado."); if (this.running) return; this.#syncCanvasSize(); this.running = true; this.raf = requestAnimationFrame(this.#frame); }
  stop() { this.running = false; cancelAnimationFrame(this.raf); this.raf = 0; this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }
  close() { this.stop(); this.landmarker?.close(); this.landmarker = null; }

  #frame = (frameTime) => {
    if (!this.running) return;
    if (this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
      && this.video.currentTime !== this.lastVideoTime && frameTime - this.lastRun >= CONFIG.inferenceIntervalMs) {
      this.lastVideoTime = this.video.currentTime;
      this.lastRun = frameTime;
      this.#syncCanvasSize();
      const timestamp = Math.max(performance.now(), this.lastTimestamp + 0.01);
      this.lastTimestamp = timestamp;
      try {
        const result = this.landmarker.detectForVideo(this.video, timestamp);
        this.#draw(result);
        this.onResult(result);
      } catch (error) { this.onError(error); this.stop(); return; }
    }
    this.raf = requestAnimationFrame(this.#frame);
  };

  #syncCanvasSize() {
    const width = this.video.videoWidth; const height = this.video.videoHeight;
    if (!width || !height || (this.canvas.width === width && this.canvas.height === height)) return;
    this.canvas.width = width; this.canvas.height = height;
  }

  #draw(result) {
    const ctx = this.ctx; const { width, height } = this.canvas;
    ctx.clearRect(0, 0, width, height);
    for (const [i, hand] of (result.landmarks ?? []).entries()) {
      if (!Array.isArray(hand) || hand.length < 21) continue;
      const handedness = result.handednesses?.[i]?.[0] ?? result.handedness?.[i]?.[0];
      const rawSide = String(handedness?.categoryName ?? handedness?.displayName ?? "").toLowerCase();
      const score = Number(handedness?.score ?? 0);
      const side = score >= CONFIG.handednessMinimum ? rawSide === "left" ? "right" : rawSide === "right" ? "left" : null : null;
      ctx.lineWidth = Math.max(2, width / 420); ctx.lineCap = "round";
      ctx.strokeStyle = side === "left" ? "#69f0c3" : side === "right" ? "#ffb5e8" : "#ffd278";
      for (const [a, b] of HAND_CONNECTIONS) {
        ctx.beginPath(); ctx.moveTo(hand[a].x * width, hand[a].y * height); ctx.lineTo(hand[b].x * width, hand[b].y * height); ctx.stroke();
      }
      ctx.fillStyle = "#ffffff";
      for (const point of hand) {
        ctx.beginPath(); ctx.arc(point.x * width, point.y * height, Math.max(3, width / 190), 0, Math.PI * 2); ctx.fill();
      }
    }
  }
}
