# Práctica 5.3 · Pestaña Voz IA dentro de Visión

Módulo de voz dentro de la pestaña **Voz IA** de Visión. Comparte la sesión, unidad, catálogo REST y WSS de la página principal. El botón **Grabar** inicia una escucha continua: di “Ali” antes de cada instrucción, y una vez armado el envío, cada orden válida se envía individualmente mientras la escucha continúa. Si una transcripción contiene varias frases que empiezan con “Ali”, se separan y procesan en orden; nunca se envía el catálogo ni una lista de movimientos en un solo comando. Di “Ali, detener” o pulsa **DETENER** para parar. El hardware físico debe permanecer desconectado.

## Flujo y contratos conocidos

- Inicio de sesión del usuario: `POST https://iotalis.duckdns.org/auth/token` con `{ "correo": "…", "password": "…" }`; la sesión se mantiene solo en memoria.
- Catálogo: `GET /comandos/vehiculo/{id}` con `Authorization: Bearer …`.
- Validación de sesión que realiza el servicio auxiliar: `GET /auth/me` con el mismo Bearer.
- Envío de un movimiento confirmado: `POST /vehiculos/{id}/movimiento` con `{ "comando_id": número, "origen": "WEB_CV" }`, el valor de origen confirmado por la aplicación Visión existente. La IA auxiliar nunca llama esta ruta.
- WSS: `wss://iotalis.duckdns.org/ws/cuenta/vehiculo/{id}`. El navegador manda `{ "access_token": "…" }` como primer mensaje después de abrir la conexión.
- Nueva ruta auxiliar (solo interpreta): `POST /voice/interpret`, audio multipart, proveedor y vehículo. Devuelve `valido`, `transcripcion`, `codigo` y `duracion_ms`; no invoca las APIs de movimientos.
- Escucha continua: el reconocimiento de voz del navegador transcribe cada frase y `POST /voice/interpret-text` valida la palabra de activación Ali y contrasta la acción con el catálogo real. Las frases claras del catálogo se resuelven directamente; Gemini interpreta las expresiones que no coinciden con un alias exacto. La clave del proveedor permanece en el servidor.

En escucha continua, **Habilitar envío** es una autorización explícita: cada frase Ali se valida contra los comandos activos devueltos por `GET /comandos/vehiculo/{id}` y genera como máximo un `POST /vehiculos/{id}/movimiento` con un solo `comando_id` real. No se manda el catálogo ni un lote de movimientos. El backend publica un evento WSS por cada solicitud aceptada. El movimiento permanece activo hasta la siguiente orden válida o hasta DETENER; no se manda un DETENER automático entre órdenes. Si el comando no existe, falla REST/WSS, se pierde la conexión o se oculta la página, la escucha se detiene y requiere rearme. DETENER tiene prioridad y no pasa por IA. REST/WSS no comprueban ejecución física.

Los comandos que comparten código para encender/apagar (sonido y LED) solo se aceptan si la transcripción contiene claramente «enciende/activa» o «apaga/desactiva». El estado se envía en `estado_salida`; las frases ambiguas se rechazan.

## Usar escucha continua

1. Abre la pestaña **Voz IA** dentro de Visión y permite el reconocimiento del micrófono.
2. Con **Modo local** activado, pulsa **Grabar** una vez y prueba: «Ali, avanza», «Ali, ve hacia atrás», «Ali, gira a la izquierda», «Ali, gira la cabina a la derecha», «Ali, sube la pala», «Ali, apaga el sonido» o «Ali, apaga el LED». En local solo se simula; no llama IA, REST ni WSS.
3. Para enviar comandos reales, inicia sesión en Visión, deja el hardware físicamente desconectado, confirma esa condición, desactiva modo local, conecta WSS y pulsa **Habilitar envío**. Después pulsa **Grabar** una vez. Cada orden empieza con «Ali»; cada orden se envía como solicitud REST individual y produce su evento WSS individual. Si dices varias frases Ali seguidas, se procesan en orden, una por una.
4. Di «Ali, detener» o pulsa **DETENER** para solicitar el comando de parada y cerrar la escucha. Al perder WSS, cambiar de unidad o cambiar de pestaña, la escucha se detiene por seguridad y hace falta habilitarla de nuevo.

La escucha continua requiere que el navegador implemente Web Speech `SpeechRecognition`. Permanece activa entre órdenes y se cierra con «Ali, detener» o el botón **DETENER**; también se detiene ante pérdida de sesión, WSS, errores o al ocultar la pestaña por seguridad. No se guarda un archivo de audio largo: el navegador reconoce las frases y la aplicación envía cada transcripción por separado a Gemini. Algunos navegadores procesan el audio mediante un servicio remoto; revisa su privacidad y disponibilidad. La documentación de [MDN SpeechRecognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) explica esa disponibilidad y el tratamiento de audio según el navegador.

## Ejecutar en local

1. Abre `frontend/` con Live Server en `http://127.0.0.1:5500`.
2. Crea un entorno para el servicio auxiliar (Python 3.11 o posterior recomendado):

   ```powershell
   cd backend
   py -m venv .venv
   .\.venv\Scripts\Activate.ps1
   python -m pip install -r requirements.txt
   Copy-Item .env.example .env
   ```

3. En `.env` agrega una clave del proveedor elegido y el nombre de un modelo vigente. La clave solo vive en el backend.
4. Instala FFmpeg/`ffprobe` para comprobar la duración de WebM, Ogg, MP4 o MP3. WAV se valida sin `ffprobe`.
5. Inicia el servicio:

   ```powershell
   uvicorn main:app --host 127.0.0.1 --port 8001
   ```

6. Abre `http://127.0.0.1:8001/docs` para ver y probar el contrato auxiliar. El navegador también requiere que AWS permita el origen exacto de Live Server en su CORS para acceder a login, catálogo, REST y WSS.

Si no tienes micrófono disponible, abre **Sin micrófono** y usa la frase de texto de prueba. Esa opción funciona solo en modo local y no llama a IA, REST ni WSS.

## Proveedores de IA

- **Gemini** acepta audio junto con instrucciones y respuesta JSON. Selecciona en AI Studio un modelo que admita audio y JSON en tu cuenta, y configura `GEMINI_API_KEY` y `GEMINI_MODEL`.
- **Groq** usa Whisper para transcribir en español y un modelo de chat compatible con JSON. Configura `GROQ_API_KEY`, `GROQ_STT_MODEL` y `GROQ_CHAT_MODEL`.
- Usa una cuenta/plan que muestre cuota gratuita disponible y no habilites facturación para esta práctica. Las cuotas, modelos y disponibilidad cambian; un HTTP 429 se muestra como cuota agotada y la app no cambia a un plan de pago. La llamada a AWS/EC2 puede tener costos independientes.
- El usuario recibe aviso de que su audio se envía al proveedor seleccionado. No se guarda audio como archivo permanente; el temporal de `ffprobe` se elimina al terminar.
- La escucha continua usa el reconocedor del navegador y envía la transcripción al servicio auxiliar. Algunos navegadores procesan el audio en su propio servicio remoto; revisa su privacidad y disponibilidad antes de usarla. El límite inicial es 20 interpretaciones por minuto por sesión.

Referencias oficiales que conviene revisar antes de elegir el modelo: [Gemini audio](https://ai.google.dev/gemini-api/docs/audio), [precios y nivel gratuito de Gemini](https://ai.google.dev/gemini-api/docs/pricing), [Groq Speech to Text](https://console.groq.com/docs/speech-to-text), [límites de Groq](https://console.groq.com/docs/rate-limits), [modelos de Groq](https://console.groq.com/docs/models).

## Publicar

- La página principal incluye esta sección dentro de su pestaña **Voz IA**. El frontend se publica junto con el resto de Visión en Vercel.
- El servicio de IA auxiliar **no queda publicado automáticamente** con Vercel: debe instalarse y exponerse por HTTPS antes de habilitar escucha continua con comandos reales.
- La URL de producción `voiceApiBaseUrl` apunta a `https://iotalis.duckdns.org/voice-ai`; el auxiliar se publica detrás de IIS/ARR y no se expone directamente el puerto 8001.
- En Vercel, la política permite micrófono y carga en iframe solo dentro del mismo sitio. La pestaña integrada solicita el permiso del micrófono al iniciar la grabación.
- Antes de habilitar escucha real, cambia `voiceApiBaseUrl` en `frontend/config.js` por la URL HTTPS del servicio auxiliar. No expongas el puerto 8001 directamente. Agrega `https://vision-self-eight.vercel.app` a `VOICE_CORS_ORIGINS` del servicio auxiliar. La API AWS valida el token y entrega el catálogo; no se modifica su configuración ni se llama a MySQL desde el navegador.
- Ejecuta FastAPI detrás del proxy HTTPS existente. No publiques `.env`, claves Gemini/Groq, contraseñas ni tokens. Configura límite de peticiones también en el proxy: el contador en memoria de este ejemplo es solo local por proceso.
- En Windows Server, instala FFmpeg para disponer de `ffprobe`: `winget install --id Gyan.FFmpeg -e`. Abre una consola nueva, verifica `ffprobe -version` y reinicia Uvicorn para que detecte el ejecutable. El estado `/health` debe cambiar de `wav-only` a `ffprobe`; sin él, la antigua ruta de audio multipart no puede validar WebM/MP4/Ogg/MP3. La escucha continua usa la transcripción del navegador y no necesita `ffprobe`.
- En el servidor Windows, si IIS publica el auxiliar bajo `/voice-ai` y reescribe esa ruta a Uvicorn en `127.0.0.1:8001`, inicia el proceso con ` .\\.venv\\Scripts\\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8001 --proxy-headers --root-path /voice-ai` desde una consola nueva. `root_path` se configura en Uvicorn, no en `FastAPI()`; después comprueba `/health` local y `https://iotalis.duckdns.org/voice-ai/health`.
- Un sitio bajo `https://ringdlugo.github.io/VisionWish/...` comparte el origen `https://ringdlugo.github.io`; el camino de la página no forma parte del origen CORS.

## Validación desde Postman

1. Abre una solicitud **WebSocket** a `wss://iotalis.duckdns.org/ws/vehiculo/1` (o la ruta WSS de cuenta documentada arriba, según el tipo de sesión que quieras validar).
2. Si usas la ruta de cuenta, envía el JSON de autenticación como primer mensaje: `{"access_token":"TOKEN_DE_LA_SESION"}`. No pegues ni guardes el token en el repositorio.
3. Mantén Postman conectado, inicia sesión en esta práctica, consulta el catálogo y arma el envío con hardware desconectado.
4. Desactiva modo local, confirma que el hardware está desconectado, habilita el envío e inicia escucha continua. Di “Ali, avanza” y después “Ali, ve hacia atrás”. Verifica que sean dos solicitudes REST individuales y dos eventos WSS separados en Postman.
5. Compara `vehiculo_id`, `comando_id`/`codigo` y hora cuando esos campos vengan en el evento. El evento WSS no prueba ejecución física.

## Publicar la página dentro de Visión

La práctica 5.3 se abre desde la pestaña Voz IA de la página principal. El frontend no puede interpretar audio con IA en la URL pública hasta que el servicio auxiliar esté desplegado por HTTPS y `voiceApiBaseUrl` apunte a esa URL.

## Estructura

```text
frontend/
  index.html
  config.js
  css/styles.css
  js/{app,audio-manager,ai-client,command-controller,api-client,ws-client,ui}.js
backend/
  main.py
  providers.py
  schemas.py
  requirements.txt
  .env.example
```

La integración posterior con CONTROL debe reutilizar su adaptador REST y arbitrar una sola fuente activa (voz, visión, sensores o joystick), enviar STOP al cambiar y no modificar las prácticas anteriores.
