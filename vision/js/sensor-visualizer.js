import { CONFIG } from "../config.js?v=6";

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const fmtDeg = (value) => (Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}°` : "—");
const fmtAcc = (value) => (Number.isFinite(value) ? value.toFixed(2) : "—");

/** Actualiza el horizonte de inclinación, aguja de rotación y lectura de aceleración. */
export function updateSensorVisualizer(elements, frame, sample) {
  const {
    stage,
    tiltDot,
    yawNeedle,
    accelFill,
    orientationReadout,
    accelReadout,
    sensorLabel,
  } = elements;

  const ori = frame?.orientation ?? sample?.orientation ?? null;
  const acc = frame?.acceleration ?? null;
  const deltas = frame?.deltas ?? null;
  const vAcc = Number.isFinite(frame?.verticalAccel) ? frame.verticalAccel : 0;

  if (orientationReadout) {
    if (ori) {
      const alphaText = Number.isFinite(ori.alpha) ? `${ori.alpha.toFixed(0)}°` : "n/d";
      const deltaText = deltas
        ? ` · Δ(${fmtDeg(deltas.deltaAlpha)}, ${fmtDeg(deltas.deltaBeta)}, ${fmtDeg(deltas.deltaGamma)})`
        : "";
      orientationReadout.textContent = `α ${alphaText} · β ${fmtDeg(ori.beta)} · γ ${fmtDeg(ori.gamma)}${deltaText}`;
    } else {
      orientationReadout.textContent = "Orientación: sin lecturas";
    }
  }

  if (accelReadout) {
    if (acc) {
      const modeTag = acc.source === "linear" ? "lineal" : "compensada";
      const vDir = vAcc >= 0 ? `↑ +${vAcc.toFixed(1)}` : `↓ ${vAcc.toFixed(1)}`;
      accelReadout.textContent = `x ${fmtAcc(acc.x)} · y ${fmtAcc(acc.y)} · z ${fmtAcc(acc.z)} · vert ${vDir} m/s² (${modeTag})`;
    } else {
      accelReadout.textContent = "Aceleración: sin lecturas";
    }
  }

  if (tiltDot) {
    const xDeg = deltas ? clamp(deltas.deltaGamma, -45, 45) : 0;
    const yDeg = deltas ? clamp(deltas.deltaBeta, -45, 45) : 0;
    const cx = 100 + (xDeg / 45) * 68;
    const cy = 100 + (yDeg / 45) * 68;
    tiltDot.setAttribute("cx", cx.toFixed(1));
    tiltDot.setAttribute("cy", cy.toFixed(1));
  }

  if (yawNeedle) {
    const yawDeg = deltas ? clamp(-deltas.deltaAlpha, -90, 90) : 0;
    yawNeedle.setAttribute("transform", `rotate(${yawDeg.toFixed(1)} 100 100)`);
  }

  if (accelFill) {
    const accelDisplayScale = 8;
    const pct = clamp((Math.abs(vAcc) / accelDisplayScale) * 100, 0, 100);
    accelFill.style.width = `${pct.toFixed(1)}%`;
    accelFill.dataset.level = Math.abs(vAcc) >= 5
      ? (vAcc >= 0 ? "up" : "down")
      : "calm";
  }

  if (stage) {
    stage.dataset.motionState = !sample?.sensorHealthy
      ? "offline"
      : frame?.emergencyStop
        ? "stop"
        : frame?.conflict
          ? "conflict"
          : frame?.key
            ? "active"
            : "neutral";
  }

  if (sensorLabel && frame?.label) {
    sensorLabel.textContent = frame.label;
  }
}
