import asyncio
import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata
import wave
from collections import defaultdict, deque
from io import BytesIO
from pathlib import Path

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from providers import ALIASES, interpret_audio, interpret_text, response_error_detail, response_error_status
from schemas import VoiceProposal

load_dotenv()

API_BASE_URL = os.getenv("API_BASE_URL", "https://iotalis.duckdns.org").rstrip("/")
MAX_AUDIO_BYTES = 2 * 1024 * 1024
MAX_DURATION_MS = 8000
AI_TIMEOUT_SECONDS = max(10, int(os.getenv("VOICE_AI_TIMEOUT_SECONDS", "25")))
REQUESTS_PER_MINUTE = max(1, int(os.getenv("VOICE_REQUESTS_PER_MINUTE", "20")))
ALLOWED_MIME = {"audio/webm", "audio/ogg", "audio/mp4", "audio/wav", "audio/x-wav", "audio/mpeg"}
STOP_NAMES = {"DETENER", "PARADA_GENERAL"}
NEGATION = re.compile(r"\b(no|nunca|jam[aá]s|det[eé]n(te|ga)?\s+de)\b", re.I)
requests_by_client: dict[str, deque[float]] = defaultdict(deque)


def _normalize_phrase(value: str) -> str:
    plain = "".join(char for char in unicodedata.normalize("NFD", value.casefold()) if not unicodedata.combining(char))
    plain = re.sub(r"\b(?:let\s+a\s+ti|ele\s+de|l\s*e\s*d)\b", "led", plain)
    return re.sub(r"\s+", " ", plain).strip()

origins = [
    origin.strip()
    for origin in os.getenv(
        "VOICE_CORS_ORIGINS",
        "http://127.0.0.1:5500,http://localhost:5500,https://vision-self-eight.vercel.app",
    ).split(",")
    if origin.strip()
]

app = FastAPI(
    title="Servicio auxiliar de voz 5.3",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.get("/health")
async def health():
    return {"service": "voice-ai", "status": "online", "providers_configured": {
        "gemini": bool(os.getenv("GEMINI_API_KEY") and os.getenv("GEMINI_MODEL")),
        "groq": bool(os.getenv("GROQ_API_KEY") and os.getenv("GROQ_CHAT_MODEL")),
    }, "duration_validator": "ffprobe" if shutil.which("ffprobe") else "wav-only"}


async def _authorized_catalog(token: str, vehicle_id: int) -> list[str]:
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    async with httpx.AsyncClient(timeout=5.0, follow_redirects=False) as client:
        identity = await client.get(f"{API_BASE_URL}/auth/me", headers=headers)
        if identity.status_code in (401, 403):
            raise HTTPException(status_code=401, detail="La sesión de Visión venció; vuelve a iniciar sesión.")
        if identity.status_code != 200:
            raise HTTPException(status_code=502, detail=f"No se pudo validar la sesión con AWS (HTTP {identity.status_code}).")
        response = await client.get(f"{API_BASE_URL}/comandos/vehiculo/{vehicle_id}", headers=headers)
        if response.status_code in (401, 403):
            raise HTTPException(status_code=401, detail="La sesión no tiene permiso para consultar el catálogo.")
        if response.status_code != 200:
            raise HTTPException(status_code=502, detail=f"No se pudo leer el catálogo real (HTTP {response.status_code}).")
        payload = response.json()
    if not isinstance(payload, list):
        raise HTTPException(status_code=502, detail="El catálogo de AWS no llegó como una lista.")
    names = [str(item.get("nombre", "")).strip().upper() for item in payload
             if isinstance(item, dict) and (item.get("activo", 1) is True or item.get("activo", 1) == 1)]
    return list(dict.fromkeys(name for name in names if name and name not in STOP_NAMES))


def _check_rate_limit(request: Request, token: str) -> None:
    host = request.client.host if request.client else "unknown"
    identity = f"{host}:{hashlib.sha256(token.encode()).hexdigest()[:16]}"
    now = time.monotonic(); events = requests_by_client[identity]
    while events and now - events[0] > 60:
        events.popleft()
    if len(events) >= REQUESTS_PER_MINUTE:
        raise HTTPException(status_code=429, detail=f"Límite de {REQUESTS_PER_MINUTE} interpretaciones por minuto. Espera y vuelve a intentar.")
    events.append(now)


def _check_file_signature(data: bytes, mime: str) -> None:
    valid = ((mime == "audio/webm" and data.startswith(b"\x1a\x45\xdf\xa3"))
             or (mime == "audio/ogg" and data.startswith(b"OggS"))
             or (mime == "audio/mp4" and b"ftyp" in data[:16])
             or (mime == "audio/mpeg" and (data.startswith(b"ID3") or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0)))
             or (mime in {"audio/wav", "audio/x-wav"} and data.startswith(b"RIFF") and data[8:12] == b"WAVE"))
    if not valid:
        raise HTTPException(status_code=415, detail="El contenido del archivo no coincide con un formato de audio permitido.")


async def _measured_duration_ms(data: bytes, mime: str) -> int:
    if mime in {"audio/wav", "audio/x-wav"}:
        try:
            with wave.open(BytesIO(data)) as wav:
                return round(wav.getnframes() / wav.getframerate() * 1000)
        except (wave.Error, ZeroDivisionError) as exc:
            raise HTTPException(status_code=415, detail="El audio WAV está dañado.") from exc
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise HTTPException(status_code=503, detail="El servidor aún no tiene ffprobe para validar la duración de este formato de audio.")
    suffix = ".webm" if mime == "audio/webm" else ".ogg" if mime == "audio/ogg" else ".mp4" if mime == "audio/mp4" else ".mp3"
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temp:
            temp.write(data); path = temp.name
        process = await asyncio.create_subprocess_exec(
            ffprobe, "-v", "error", "-show_entries", "format=duration:stream=duration", "-of", "default=noprint_wrappers=1:nokey=1", path,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=5)
        if process.returncode != 0:
            raise ValueError("ffprobe rechazó el archivo")
        durations = []
        for value in stdout.decode(errors="replace").splitlines():
            try:
                duration = float(value.strip())
            except ValueError:
                continue
            if duration > 0 and duration < 60:
                durations.append(duration)
        if durations:
            return round(max(durations) * 1000)

        # WebM generado por MediaRecorder puede omitir la duración del contenedor.
        # En ese caso medimos el intervalo cubierto por los paquetes de audio.
        process = await asyncio.create_subprocess_exec(
            ffprobe, "-v", "error", "-select_streams", "a:0", "-show_packets",
            "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", path,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=5)
        if process.returncode != 0:
            raise ValueError("ffprobe no pudo leer los paquetes de audio")
        starts, ends = [], []
        for line in stdout.decode(errors="replace").splitlines():
            fields = [field.strip() for field in line.split(",")]
            try:
                start = float(fields[0])
                packet_duration = float(fields[1])
            except (IndexError, ValueError):
                continue
            if packet_duration > 0:
                starts.append(start)
                ends.append(start + packet_duration)
        if not starts:
            raise ValueError("ffprobe no encontró duración ni paquetes de audio medibles")
        return round((max(ends) - min(starts)) * 1000)
    except (ValueError, asyncio.TimeoutError, OSError) as exc:
        raise HTTPException(status_code=415, detail="No se pudo comprobar la duración del audio.") from exc
    finally:
        if "path" in locals():
            Path(path).unlink(missing_ok=True)


def _validate_proposal(proposal: VoiceProposal, catalog: list[str], *, require_wake_word: bool = False) -> VoiceProposal:
    transcript = _normalize_phrase(proposal.transcripcion)
    if require_wake_word and not re.match(r"^(?:(?:oye|hey)\s+)?ali\b", transcript):
        raise HTTPException(status_code=422, detail="Inicia la instrucción diciendo Ali.")
    if not proposal.valido:
        return VoiceProposal(valido=False, transcripcion=proposal.transcripcion, codigo=None, duracion_ms=0)
    if not proposal.codigo or proposal.codigo not in catalog:
        raise HTTPException(status_code=422, detail="La IA propuso un comando que no existe en el catálogo activo.")
    if proposal.codigo in STOP_NAMES:
        raise HTTPException(status_code=422, detail="Usa el botón DETENER; no requiere interpretación de IA.")
    if NEGATION.search(transcript):
        raise HTTPException(status_code=422, detail="La frase contiene una negación; no se creó una orden.")
    normalized_aliases = {name: tuple(_normalize_phrase(alias) for alias in aliases) for name, aliases in ALIASES.items()}
    mentioned = {name for name, aliases in normalized_aliases.items() if name in catalog and any(alias in transcript for alias in aliases)}
    if len(mentioned) > 1:
        raise HTTPException(status_code=422, detail="La transcripción contiene más de una acción; repite una sola instrucción.")
    if mentioned != {proposal.codigo}:
        raise HTTPException(status_code=422, detail="La transcripción no corresponde de forma clara al comando propuesto.")
    if proposal.codigo in {"ACTIVAR_SONIDO", "ENCENDER_LED", "ACTIVAR_MODO"}:
        state_words = re.findall(r"\b(apaga|apagar|apagado|apagada|desactiva|desactivar|desactivado|desactivada|enciende|encender|encendido|encendida|prende|prender|prendido|prendida|activa|activar|activado|activada)\b", transcript)
        if len(state_words) != 1:
            raise HTTPException(status_code=422, detail="La instrucción debe decir claramente si quieres activar o desactivar.")
    if not 500 <= proposal.duracion_ms <= 1000:
        raise HTTPException(status_code=422, detail="La duración simulada debe estar entre 500 y 1000 ms.")
    return proposal


@app.post("/voice/interpret", response_model=VoiceProposal)
async def voice_interpret(
    request: Request,
    audio: UploadFile = File(...),
    provider: str = Form(...),
    duration_ms: int = Form(..., ge=1, le=MAX_DURATION_MS),
    vehicle_id: int = Form(..., ge=1),
    authorization: str | None = Header(default=None),
):
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Envía la sesión de Visión mediante Authorization Bearer.")
    token = authorization.split(" ", 1)[1].strip()
    _check_rate_limit(request, token)
    mime = (audio.content_type or "").split(";", 1)[0].lower()
    if mime not in ALLOWED_MIME:
        raise HTTPException(status_code=415, detail="Formato no permitido. Usa WebM, Ogg, MP4, WAV o MP3.")
    data = await audio.read(MAX_AUDIO_BYTES + 1)
    await audio.close()
    if not data:
        raise HTTPException(status_code=422, detail="La grabación está vacía.")
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="El audio supera el máximo de 2 MB.")
    _check_file_signature(data, mime)
    measured_ms = await _measured_duration_ms(data, mime)
    if measured_ms <= 0 or measured_ms > MAX_DURATION_MS:
        raise HTTPException(status_code=413, detail="El audio debe durar entre 1 y 8 segundos.")
    # La duración que envía el navegador solo sirve como comprobación adicional; manda la medida del servidor.
    if abs(measured_ms - duration_ms) > 1500:
        raise HTTPException(status_code=422, detail="La duración del audio no coincide con la grabación declarada.")
    catalog = await _authorized_catalog(token, vehicle_id)
    if not catalog:
        raise HTTPException(status_code=422, detail="El catálogo no tiene comandos activos para interpretar.")
    try:
        proposal = await asyncio.wait_for(interpret_audio(provider, data, mime, audio.filename or "instruccion", catalog), timeout=AI_TIMEOUT_SECONDS)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail=f"La interpretación excedió {AI_TIMEOUT_SECONDS} segundos; no se propuso ningún movimiento.") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        status = response_error_status(exc)
        detail = response_error_detail(exc)
        raise HTTPException(status_code=status, detail=detail) from exc
    return _validate_proposal(proposal, catalog)


@app.post("/voice/interpret-text", response_model=VoiceProposal)
async def voice_interpret_text(
    request: Request,
    transcript: str = Form(..., min_length=2, max_length=300),
    provider: str = Form(...),
    vehicle_id: int = Form(..., ge=1),
    authorization: str | None = Header(default=None),
):
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Envía la sesión de Visión mediante Authorization Bearer.")
    token = authorization.split(" ", 1)[1].strip()
    _check_rate_limit(request, token)
    normalized = _normalize_phrase(transcript)
    if not re.match(r"^(?:(?:oye|hey)\s+)?ali\b", normalized):
        raise HTTPException(status_code=422, detail="Inicia la instrucción diciendo Ali.")
    if re.search(r"\b(detener|apagate|detente|deten|detener todo|parar todo|para todo|apaga todo|finaliza escucha|parada general)\b", normalized):
        raise HTTPException(status_code=422, detail="La orden de detener se procesa directamente; no requiere IA.")
    catalog = await _authorized_catalog(token, vehicle_id)
    if not catalog:
        raise HTTPException(status_code=422, detail="El catálogo no tiene comandos activos para interpretar.")
    try:
        proposal = await asyncio.wait_for(interpret_text(provider, transcript.strip(), catalog), timeout=AI_TIMEOUT_SECONDS)
    except asyncio.TimeoutError as exc:
        raise HTTPException(status_code=504, detail=f"La interpretación excedió {AI_TIMEOUT_SECONDS} segundos; no se propuso ningún movimiento.") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        status = response_error_status(exc)
        detail = response_error_detail(exc)
        raise HTTPException(status_code=status, detail=detail) from exc
    return _validate_proposal(proposal, catalog, require_wake_word=True)
