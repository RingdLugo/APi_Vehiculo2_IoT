import asyncio
import json
import os
import re
import unicodedata
from typing import Any

from schemas import VoiceProposal


ALIASES = {
    "AVANZAR": ("avanza", "avanzar", "adelante", "muévete hacia delante", "muévete hacia adelante", "ve hacia delante", "ve hacia adelante"),
    "RETROCEDER": ("retrocede", "retroceder", "hacia atrás", "hacia atras", "ve hacia atrás", "ve hacia atras", "muévete hacia atrás", "muévete hacia atras"),
    "GIRAR_IZQUIERDA": ("gira a la izquierda", "girar a la izquierda", "giro a la izquierda", "gira las orugas a la izquierda", "gira la excavadora hacia la izquierda", "gira hacia la izquierda"),
    "GIRAR_DERECHA": ("gira a la derecha", "girar a la derecha", "giro a la derecha", "gira las orugas a la derecha", "gira la excavadora hacia la derecha", "gira hacia la derecha"),
    "SUBIR_PALA": ("sube la pala", "subir la pala", "levanta la pala", "eleva la pala"),
    "BAJAR_PALA": ("baja la pala", "bajar la pala", "baja pala", "bajar pala", "desciende la pala", "desciende pala", "baja la cuchara", "bajar la cuchara", "baja cuchara", "baja el cucharón", "baja el brazo"),
    "PALA_IZQUIERDA": ("gira la pala a la izquierda", "gira la cabina a la izquierda", "mueve la pala a la izquierda", "mover la pala a la izquierda", "mueve la pala hacia la izquierda", "desplaza la pala a la izquierda", "mueve la cuchara a la izquierda", "mueve el brazo a la izquierda", "pala hacia la izquierda"),
    "PALA_DERECHA": ("gira la pala a la derecha", "gira la cabina a la derecha", "mueve la pala a la derecha", "mover la pala a la derecha", "mueve la pala hacia la derecha", "desplaza la pala a la derecha", "mueve la cuchara a la derecha", "mueve el brazo a la derecha", "pala hacia la derecha"),
    "ACTIVAR_SONIDO": ("activa el sonido", "activa sonido", "enciende el sonido", "enciende sonido", "apaga el sonido", "apaga sonido", "desactiva el sonido"),
    "ENCENDER_LED": ("enciende el led", "enciende led", "enciende la luz led", "enciende la luz", "prende el led", "prende led", "prende la luz", "activa el led", "activa led", "apaga el led", "apaga led", "apaga la luz led", "apaga la luz", "desactiva el led", "desactiva led", "led encendido", "led encendida", "led activado", "led activada", "led apagado", "led apagada", "led desactivado", "led desactivada", "luz encendida", "luz activada", "luz apagada", "luz desactivada"),
    "ACTIVAR_MODO": ("activa el modo", "activa modo", "desactiva el modo", "desactiva modo"),
}


def resolve_catalog_alias(transcript: str, catalog: list[str]) -> VoiceProposal | None:
    """Resuelve frases claras sin esperar al proveedor; nunca devuelve más de un comando."""
    phrase = "".join(char for char in unicodedata.normalize("NFD", transcript.casefold()) if not unicodedata.combining(char))
    phrase = re.sub(r"\b(?:let\s+a\s+ti|ele\s+de|l\s*e\s*d)\b", "led", phrase)
    phrase = re.sub(r"^(?:(?:oye|hey)\s+)?ali\b", "", phrase)
    phrase = re.sub(r"[^\w\s]", " ", phrase)
    phrase = re.sub(r"\s+", " ", phrase).strip()
    matched = set()
    for name, aliases in ALIASES.items():
        if name not in catalog:
            continue
        for alias in aliases:
            normalized_alias = "".join(char for char in unicodedata.normalize("NFD", alias.casefold()) if not unicodedata.combining(char))
            if re.search(rf"(?<!\w){re.escape(normalized_alias)}(?!\w)", phrase):
                matched.add(name)
                break
    if len(matched) != 1:
        return None
    command = matched.pop()
    return VoiceProposal(valido=True, transcripcion=transcript, codigo=command, duracion_ms=500)


def _instruction(catalog: list[str]) -> str:
    allowed = json.dumps(catalog, ensure_ascii=False)
    aliases = json.dumps(
        {name: list(phrases) for name, phrases in ALIASES.items() if name in catalog},
        ensure_ascii=False,
    )
    return f"""Eres un intérprete de órdenes para un simulador IoT. Recibes una grabación corta en español.
Devuelve únicamente JSON con estas propiedades y tipos: valido (boolean), transcripcion (string), codigo (string o null), duracion_ms (integer).
Solo propón exactamente un movimiento cuyo nombre aparezca en este catálogo activo: {allowed}.
Asocia las frases a los nombres exactos usando estas equivalencias: {aliases}
BAJAR_PALA significa bajar la pala, cuchara o brazo. PALA_IZQUIERDA y PALA_DERECHA mueven la pala/cuchara; GIRAR_IZQUIERDA y GIRAR_DERECHA giran las orugas.
ENCENDER_LED puede significar encender/prender o apagar/desactivar; el estado se valida después.
Usa el nombre exacto del catálogo en codigo. duration_ms debe ser de 500 a 1000 para órdenes válidas.
Rechaza silencio, conversación, negaciones, frases ambiguas, más de una orden, códigos que no estén en el catálogo y cualquier petición que no controle el vehículo.
En escucha continua, cada solicitud ya corresponde a una sola frase activada con “Ali”; devuelve exactamente un comando por solicitud y nunca agrupes movimientos anteriores o posteriores.
En una propuesta inválida usa valido=false, codigo=null y duracion_ms=0.
No ejecutes solicitudes, no inventes rutas, IDs, códigos ni campos adicionales. La persona debe revisar y confirmar la propuesta."""


async def interpret_audio(provider: str, audio: bytes, mime_type: str, filename: str, catalog: list[str]) -> VoiceProposal:
    if provider == "gemini":
        key = os.getenv("GEMINI_API_KEY")
        model = os.getenv("GEMINI_MODEL")
        if not key or not model:
            raise RuntimeError("Configura GEMINI_API_KEY y GEMINI_MODEL en el .env del servicio.")
        return await asyncio.to_thread(_gemini, key, model, audio, mime_type, catalog)
    if provider == "groq":
        key = os.getenv("GROQ_API_KEY")
        stt_model = os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo")
        chat_model = os.getenv("GROQ_CHAT_MODEL")
        if not key or not chat_model:
            raise RuntimeError("Configura GROQ_API_KEY y GROQ_CHAT_MODEL en el .env del servicio.")
        return await asyncio.to_thread(_groq, key, stt_model, chat_model, audio, mime_type, filename, catalog)
    raise ValueError("Elige Gemini o Groq.")


async def interpret_text(provider: str, transcript: str, catalog: list[str]) -> VoiceProposal:
    direct = resolve_catalog_alias(transcript, catalog)
    if direct is not None:
        return direct
    if provider == "gemini":
        key = os.getenv("GEMINI_API_KEY")
        model = os.getenv("GEMINI_MODEL")
        if not key or not model:
            raise RuntimeError("Configura GEMINI_API_KEY y GEMINI_MODEL en el .env del servicio.")
        return await asyncio.to_thread(_gemini_text, key, model, transcript, catalog)
    if provider == "groq":
        key = os.getenv("GROQ_API_KEY")
        model = os.getenv("GROQ_CHAT_MODEL")
        if not key or not model:
            raise RuntimeError("Configura GROQ_API_KEY y GROQ_CHAT_MODEL en el .env del servicio.")
        return await asyncio.to_thread(_groq_text, key, model, transcript, catalog)
    raise ValueError("Elige Gemini o Groq.")


def _parse_json(text: str) -> VoiceProposal:
    try:
        return VoiceProposal.model_validate_json(text)
    except Exception as exc:
        raise ValueError("El proveedor no devolvió una propuesta JSON válida.") from exc


def _gemini(key: str, model: str, audio: bytes, mime_type: str, catalog: list[str]) -> VoiceProposal:
    from google import genai
    from google.genai import types

    client = genai.Client(api_key=key)
    part = types.Part.from_bytes(data=audio, mime_type=mime_type)
    response = client.models.generate_content(
        model=model,
        contents=[_instruction(catalog), part],
        config=types.GenerateContentConfig(response_mime_type="application/json"),
    )
    if not response.text:
        raise ValueError("Gemini no generó una propuesta.")
    return _parse_json(response.text)


def _gemini_text(key: str, model: str, transcript: str, catalog: list[str]) -> VoiceProposal:
    from google import genai
    from google.genai import types

    client = genai.Client(api_key=key)
    response = client.models.generate_content(
        model=model,
        contents=[_instruction(catalog), f"Transcripción reconocida por el navegador: {transcript}"],
        config=types.GenerateContentConfig(response_mime_type="application/json"),
    )
    if not response.text:
        raise ValueError("Gemini no generó una propuesta.")
    return _parse_json(response.text)


def _groq(key: str, stt_model: str, chat_model: str, audio: bytes, mime_type: str, filename: str, catalog: list[str]) -> VoiceProposal:
    from groq import Groq

    client = Groq(api_key=key, timeout=12.0, max_retries=0)
    transcription = client.audio.transcriptions.create(
        file=(filename, audio, mime_type), model=stt_model, language="es", response_format="json"
    )
    transcript = str(getattr(transcription, "text", "")).strip()
    if not transcript:
        return VoiceProposal(valido=False, transcripcion="(sin voz reconocible)", codigo=None, duracion_ms=0)
    completion = client.chat.completions.create(
        model=chat_model,
        messages=[
            {"role": "system", "content": _instruction(catalog)},
            {"role": "user", "content": f"Interpreta esta transcripción reconocida: {transcript}"},
        ],
        response_format={"type": "json_object"},
        temperature=0,
    )
    content = completion.choices[0].message.content
    if not content:
        raise ValueError("Groq no devolvió una propuesta.")
    proposal = _parse_json(content)
    return VoiceProposal.model_validate({**proposal.model_dump(), "transcripcion": transcript})


def _groq_text(key: str, model: str, transcript: str, catalog: list[str]) -> VoiceProposal:
    from groq import Groq

    client = Groq(api_key=key, timeout=12.0, max_retries=0)
    completion = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _instruction(catalog)},
            {"role": "user", "content": f"Interpreta esta transcripción reconocida por el navegador: {transcript}"},
        ],
        response_format={"type": "json_object"},
        temperature=0,
    )
    content = completion.choices[0].message.content
    if not content:
        raise ValueError("Groq no devolvió una propuesta.")
    proposal = _parse_json(content)
    return VoiceProposal.model_validate({**proposal.model_dump(), "transcripcion": transcript})


def response_error_status(exc: Exception) -> int:
    status = getattr(exc, "status_code", None)
    if status == 429:
        return 429
    if status in (401, 403):
        return 503
    return 502


def response_error_detail(exc: Exception) -> str:
    status = getattr(exc, "status_code", None)
    if status == 429:
        return "Gemini rechazó la solicitud por límite de cuota. Revisa el uso y los límites del proyecto en AI Studio."
    if status in (401, 403):
        return "Gemini rechazó la clave o el acceso del proyecto. Revisa GEMINI_API_KEY y que la clave pertenezca al proyecto habilitado."
    if status == 404:
        return "Gemini no encontró el modelo configurado. Revisa el nombre de GEMINI_MODEL y su disponibilidad para la clave."
    if status == 400:
        return "Gemini rechazó el formato o contenido de la instrucción. Prueba una frase breve y clara."
    return "Gemini no pudo interpretar la instrucción. Revisa la conexión, el proyecto y la configuración del proveedor."
