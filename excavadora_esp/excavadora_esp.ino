#include <ESP8266WiFi.h>
#include <WiFiManager.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <LittleFS.h>

const unsigned long BAUDIOS_SERIE = 115200;

const char* PREFIJO_AP  = "EXCAVADORAAlis-";
// Cambia esta clave antes de habilitar el portal de configuración.
const char* PASSWORD_AP = "CAMBIAR-CLAVE-AP"; // Sustituye por una clave propia de 8+ caracteres.

const byte PIN_DATA  = 13;
const byte PIN_CLOCK = 14;
const byte PIN_LATCH = 12;

const uint8_t       PIN_RESET       = 4;
const unsigned long TIEMPO_RESET_MS = 5000;
const unsigned long ANTIREBOTE_MS   = 50;

const uint16_t      TIMEOUT_CONEXION_S      = 20;
const unsigned long INTERVALO_RECONEXION_MS = 10000;
const unsigned long REINTENTO_PORTAL_MS     = 300000;
const unsigned long INTERVALO_REPORTE_MS    = 30000;

const char*    ARCHIVO_CONFIG       = "/config.json";
// Usa el dominio HTTPS publicado para que TLS/SNI llegue al certificado correcto de IIS.
const char*    SERVIDOR_POR_DEFECTO = "iotalis.duckdns.org";
const uint16_t PUERTO_TLS           = 443;
const int      VEHICULO_POR_DEFECTO = 1;
const bool     CERTIFICADO_SHA1_CONFIGURADO = true;
const uint8_t CERTIFICADO_SHA1[20] = {
  0x25, 0x94, 0x12, 0x44, 0xF9,
  0x9F, 0x3B, 0x1E, 0x6F, 0x33,
  0x10, 0x39, 0x43, 0x1D, 0xDA,
  0xE0, 0xC4, 0x3C, 0x80, 0xBD
};

const uint32_t WS_RECONEXION_MS   = 5000;
// IIS/ARR y las redes Wi-Fi pueden tardar varios segundos en contestar el PONG.
// Un margen de 2 s cortaba WSS durante ráfagas de control o latencia momentánea.
const uint32_t WS_PING_MS         = 15000;
const uint32_t WS_PONG_TIMEOUT_MS = 10000;
const uint8_t  WS_FALLOS_MAXIMOS  = 3;

const bool MOSTRAR_MENSAJES_WS = true;

const bool MODO_SOLO_MENSAJES = false;

const unsigned long TIEMPO_MAXIMO_INDIVIDUAL_MS = 0;

struct Configuracion {
  char     host[64];
  int      vehiculoId;
};
Configuracion config;

WiFiManager      wm;
WebSocketsClient ws;
String           nombreDispositivo;

WiFiManagerParameter* paramHost     = nullptr;
WiFiManagerParameter* paramVehiculo = nullptr;
bool guardarConfigPendiente = false;

bool portalActivo    = false;
bool estabaConectado = false;
unsigned long inicioPortal = 0;
unsigned long ultimoIntentoReconexion = 0;
unsigned long ultimoReporte = 0;

bool wsIniciado   = false;
bool wsConectado  = false;

uint16_t      estadoSalidas   = 0;
bool          hayLimite       = false;
unsigned long finMovimientoMs = 0;

bool          pulsando = false;
unsigned long inicioPulsacion = 0;
unsigned long ultimaLecturaBaja = 0;
unsigned long segundosAvisados = 0;

String lineaSerie = "";

void actualizarSalidas(uint16_t valor) {
  digitalWrite(PIN_LATCH, LOW);
  shiftOut(PIN_DATA, PIN_CLOCK, MSBFIRST, valor >> 8);
  shiftOut(PIN_DATA, PIN_CLOCK, MSBFIRST, valor & 0xFF);
  digitalWrite(PIN_LATCH, HIGH);
  estadoSalidas = valor;
}

void detenerTodo(const char* motivo) {
  actualizarSalidas(0);
  hayLimite = false;
  Serial.print("[MOV] DETENER TODO - ");
  Serial.println(motivo);
}

void aplicarComando(int codigo, const char* nombre, uint16_t mascara, unsigned long duracionMs) {
  if (MODO_SOLO_MENSAJES) {
    Serial.print("[MOV] (MODO PRUEBA) "); Serial.print(nombre);
    Serial.print(" (codigo "); Serial.print(codigo);
    Serial.print(") -> mascara 0x"); Serial.print(mascara, HEX);
    Serial.println(" NO se aplica a las salidas.");
    return;
  }

  actualizarSalidas(mascara);

  Serial.print("[MOV] "); Serial.print(nombre);
  Serial.print(" (codigo "); Serial.print(codigo);
  Serial.print(") -> mascara 0x"); Serial.println(mascara, HEX);

  if (mascara == 0) {
    hayLimite = false;
    return;
  }

  unsigned long limite = (duracionMs > 0) ? duracionMs : TIEMPO_MAXIMO_INDIVIDUAL_MS;
  if (limite > 0) {
    hayLimite = true;
    finMovimientoMs = millis() + limite;
  } else {
    hayLimite = false;
  }
}

void revisarFinDeMovimiento() {
  if (hayLimite && estadoSalidas != 0 && (long)(millis() - finMovimientoMs) >= 0) {
    detenerTodo("fin de la duracion del movimiento");
  }
}

void cargarConfiguracionPorDefecto() {
  strlcpy(config.host, SERVIDOR_POR_DEFECTO, sizeof(config.host));
  config.vehiculoId = VEHICULO_POR_DEFECTO;
}

bool esHostLocalhost(const String& host) {
  return host.equalsIgnoreCase("localhost") || host == "::1" || host.startsWith("127.");
}

bool configuracionValida() {
  return strlen(config.host) > 0 && config.vehiculoId > 0;
}

void cargarConfiguracion() {
  cargarConfiguracionPorDefecto();

  if (!LittleFS.begin()) {
    Serial.println("[CFG] No se pudo montar LittleFS (revisa Flash Size con FS).");
    return;
  }
  if (!LittleFS.exists(ARCHIVO_CONFIG)) {
    Serial.println("[CFG] Aun no hay configuracion del servidor guardada.");
    return;
  }

  File f = LittleFS.open(ARCHIVO_CONFIG, "r");
  if (!f) return;

  JsonDocument doc;
  DeserializationError error = deserializeJson(doc, f);
  f.close();
  if (error) {
    Serial.println("[CFG] Archivo de configuracion danado. Se usan valores por defecto.");
    return;
  }

  strlcpy(config.host, doc["host"] | "", sizeof(config.host));
  // La unidad física que usa este firmware quedó identificada como vehículo 1.
  // Sobrescribe también el valor antiguo almacenado en LittleFS (por ejemplo, 5).
  config.vehiculoId = VEHICULO_POR_DEFECTO;
  if (strlen(config.host) == 0) {
    strlcpy(config.host, SERVIDOR_POR_DEFECTO, sizeof(config.host));
  }
  if (esHostLocalhost(String(config.host))) {
    Serial.println("[CFG] La direccion guardada es localhost y no es accesible desde la ESP.");
    strlcpy(config.host, SERVIDOR_POR_DEFECTO, sizeof(config.host));
  }
}

void guardarConfiguracion() {
  File f = LittleFS.open(ARCHIVO_CONFIG, "w");
  if (!f) {
    Serial.println("[CFG] No se pudo guardar la configuracion.");
    return;
  }
  JsonDocument doc;
  doc["host"]     = config.host;
  doc["vehiculo"] = config.vehiculoId;
  serializeJson(doc, f);
  f.close();
  Serial.println("[CFG] Configuracion guardada.");
}

void imprimirConfiguracion() {
  Serial.println("------- CONFIGURACION DEL SERVIDOR -------");
  Serial.print("Servidor : "); Serial.println(strlen(config.host) ? config.host : "(sin configurar)");
  Serial.println("Protocolo: WSS");
  Serial.print("Puerto   : "); Serial.println(PUERTO_TLS);
  Serial.print("Vehiculo : "); Serial.println(config.vehiculoId);
  Serial.println("Token WSS: no requerido para el vehiculo 1");
  Serial.print("Ruta WS  : /ws/vehiculo/"); Serial.println(config.vehiculoId);
  Serial.println("-------------------------------------------");
}

void procesarMensaje(const uint8_t* payload, size_t length) {
  JsonDocument filtro;
  filtro["tipo"] = true;
  filtro["vehiculo_id"] = true;
  filtro["codigo"] = true;
  filtro["duracion_ms"] = true;
  filtro["texto"] = true;
  filtro["nombre"] = true;
  filtro["mascara"] = true;
  filtro["estado_salida"] = true;
  filtro["accion_salida"] = true;

  JsonDocument doc;
  DeserializationError error =
      deserializeJson(doc, payload, length, DeserializationOption::Filter(filtro));
  if (error) {
    Serial.print("[WS] JSON invalido: "); Serial.println(error.c_str());
    return;
  }

  const char* tipo = doc["tipo"] | "";
  int vehiculo = doc["vehiculo_id"] | -1;

  if (vehiculo != config.vehiculoId) {
    Serial.println("[WS] Mensaje de otro vehiculo. Ignorado.");
    return;
  }

  if (strcmp(tipo, "movimiento_individual") == 0 || strcmp(tipo, "demo_movimiento") == 0) {
    bool esDemo = (strcmp(tipo, "demo_movimiento") == 0);

    JsonVariant campoMascara = doc["mascara"];
    if (campoMascara.isNull()) {
      Serial.println("[MOV] El servidor no envio mascara para este comando. Ignorado.");
      return;
    }
    long mascara = campoMascara.as<long>();
    if (mascara < 0 || mascara > 0xFFFF) {
      Serial.println("[MOV] Mascara fuera de rango (0-65535). Ignorado.");
      return;
    }

    int codigo = doc["codigo"] | -1;
    const char* nombre = doc["nombre"] | "(sin nombre)";
    unsigned long duracion = esDemo ? (doc["duracion_ms"] | 0) : 0;
    JsonVariant estadoSalida = doc["estado_salida"];
    if (!esDemo && !estadoSalida.isNull()) {
      bool permiteConmutar =
          (strcmp(nombre, "ENCENDER_LED") == 0 && mascara == 0x0400) ||
          (strcmp(nombre, "ACTIVAR_SONIDO") == 0 && mascara == 0x0100);
      if (!permiteConmutar || !estadoSalida.is<bool>()) {
        Serial.println("[MOV] Estado de salida invalido para el comando. Ignorado.");
        return;
      }

      uint16_t nuevaSalida = estadoSalida.as<bool>()
          ? (estadoSalidas | (uint16_t)mascara)
          : (estadoSalidas & (uint16_t)(~(uint16_t)mascara));
      actualizarSalidas(nuevaSalida);
      const char* accionSalida = doc["accion_salida"] | nombre;
      Serial.print("[MOV] "); Serial.print(accionSalida);
      Serial.print(" -> salidas 0x"); Serial.println(estadoSalidas, HEX);
    } else {
      aplicarComando(codigo, nombre, (uint16_t)mascara, duracion);
    }

  } else if (strcmp(tipo, "mensaje") == 0) {
    const char* texto = doc["texto"] | "";
    Serial.println();
    Serial.println("==========================================");
    Serial.print  ("[API] MENSAJE DE FASTAPI: "); Serial.println(texto);
    Serial.println("==========================================");

  } else if (strcmp(tipo, "demo_inicio") == 0) {
    Serial.println("[DEMO] Inicio de la secuencia.");

  } else if (strcmp(tipo, "demo_fin") == 0) {
    detenerTodo("DEMO finalizada");

  } else if (strcmp(tipo, "demo_cancelada") == 0) {
    detenerTodo("DEMO cancelada");

  } else if (strcmp(tipo, "demo_error") == 0) {
    detenerTodo("error en la DEMO");

  } else if (strcmp(tipo, "conexion_establecida") == 0) {
    wsConectado = true;
    Serial.println("[WS] Servidor confirmo la conexion.");
  }
}

void mostrarMensajeWebSocket(const uint8_t* payload, size_t length) {
  Serial.println();
  Serial.print("[WS] <<< MENSAJE RECIBIDO (");
  Serial.print(length);
  Serial.println(" bytes):");
  Serial.write(payload, length);
  Serial.println();
}

void eventoWebSocket(WStype_t tipo, uint8_t* payload, size_t length) {
  switch (tipo) {
    case WStype_CONNECTED:
      wsConectado = false;
      Serial.println("[WS] Transporte abierto; esperando confirmacion del servidor.");
      break;

    case WStype_DISCONNECTED:
      Serial.println("[WS] Conexion con el servidor perdida o rechazada.");
      detenerTodo("WebSocket desconectado");
      wsConectado = false;
      break;

    case WStype_TEXT:
      if (MOSTRAR_MENSAJES_WS) mostrarMensajeWebSocket(payload, length);
      procesarMensaje(payload, length);
      break;

    default:
      break;
  }
}

void iniciarWebSocket() {
  if (wsIniciado) return;
  if (!configuracionValida()) {
  Serial.println("[WS] Configura servidor e ID en el portal antes de conectar.");
    return;
  }
  if (!CERTIFICADO_SHA1_CONFIGURADO) {
    Serial.println("[WS] WSS bloqueado: configura la huella SHA1 del certificado TLS antes de conectar.");
    return;
  }

  String ruta = "/ws/vehiculo/" + String(config.vehiculoId);
  Serial.print("[WS] Conectando a wss://"); Serial.print(config.host);
  Serial.print(":"); Serial.print(PUERTO_TLS); Serial.println(ruta);

  ws.beginSSL(config.host, PUERTO_TLS, ruta.c_str(), CERTIFICADO_SHA1);
  ws.onEvent(eventoWebSocket);
  ws.setReconnectInterval(WS_RECONEXION_MS);
  ws.enableHeartbeat(WS_PING_MS, WS_PONG_TIMEOUT_MS, WS_FALLOS_MAXIMOS);
  wsIniciado = true;
}

void detenerWebSocket() {
  if (!wsIniciado) return;
  ws.disconnect();
  wsIniciado = false;
  wsConectado = false;
}

void reiniciarWebSocket() {
  detenerWebSocket();
  if (WiFi.status() == WL_CONNECTED) iniciarWebSocket();
}

String obtenerMacSinSeparadores() {
  String mac = WiFi.macAddress();
  mac.replace(":", "");
  mac.toUpperCase();
  return mac;
}

String construirNombreDispositivo() {
  String mac = obtenerMacSinSeparadores();
  return String(PREFIJO_AP) + mac.substring(mac.length() - 6);
}

const char* describirEstado(wl_status_t estado) {
  switch (estado) {
    case WL_CONNECTED:       return "CONECTADO";
    case WL_NO_SSID_AVAIL:   return "RED NO ENCONTRADA";
    case WL_CONNECT_FAILED:  return "FALLO DE CONEXION";
    case WL_CONNECTION_LOST: return "CONEXION PERDIDA";
    case WL_WRONG_PASSWORD:  return "CONTRASENA INCORRECTA";
    case WL_DISCONNECTED:    return "DESCONECTADO";
    case WL_IDLE_STATUS:     return "EN ESPERA";
    default:                 return "DESCONOCIDO";
  }
}

void imprimirInfoDispositivo() {
  Serial.println();
  Serial.println("==========================================");
  Serial.println("      EXCAVADORA IoT - FIRMWARE ESP8266");
  Serial.println("==========================================");
  Serial.print("Dispositivo : "); Serial.println(nombreDispositivo);
  Serial.print("MAC         : "); Serial.println(WiFi.macAddress());
  Serial.println("==========================================");
}

void imprimirInfoConexion() {
  Serial.println();
  Serial.println("------- ESTADO DE LA CONEXION WI-FI -------");
  Serial.print("Dispositivo : "); Serial.println(nombreDispositivo);
  Serial.print("MAC         : "); Serial.println(WiFi.macAddress());
  Serial.print("Estado      : "); Serial.println(describirEstado(WiFi.status()));
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("SSID        : "); Serial.println(WiFi.SSID());
    Serial.print("IPv4        : "); Serial.println(WiFi.localIP());
    Serial.print("Mascara     : "); Serial.println(WiFi.subnetMask());
    Serial.print("Gateway     : "); Serial.println(WiFi.gatewayIP());
    Serial.print("RSSI        : "); Serial.print(WiFi.RSSI()); Serial.println(" dBm");
  }
  Serial.println("-------------------------------------------");
}

void alEntrarEnModoConfiguracion(WiFiManager* gestor) {
  portalActivo = true;
  inicioPortal = millis();
  detenerWebSocket();
  detenerTodo("modo de configuracion Wi-Fi");

  Serial.println();
  Serial.println("[PORTAL] *** MODO DE CONFIGURACION ACTIVADO ***");
  Serial.print("[PORTAL] Red Wi-Fi del equipo : "); Serial.println(nombreDispositivo);
  Serial.println("[PORTAL] La clave del portal no se muestra por seguridad.");
  Serial.print("[PORTAL] Abre en el telefono  : http://"); Serial.println(WiFi.softAPIP());
}

void alGuardarConfiguracion() {
  guardarConfigPendiente = true;
  Serial.println("[PORTAL] Datos recibidos. Intentando conectar...");
}

void configurarParametrosPortal() {
  static char vehiculoTxt[8];
  snprintf(vehiculoTxt, sizeof(vehiculoTxt), "%d", config.vehiculoId);

  paramHost     = new WiFiManagerParameter("servidor", "IP o dominio del servidor FastAPI",
                                           config.host, sizeof(config.host) - 1);
  paramVehiculo = new WiFiManagerParameter("vehiculo", "ID del vehiculo",
                                           vehiculoTxt, 5, "type=\"number\"");
  wm.addParameter(paramHost);
  wm.addParameter(paramVehiculo);
}

void procesarParametrosPendientes() {
  if (!guardarConfigPendiente) return;
  guardarConfigPendiente = false;

  String host = String(paramHost->getValue());
  host.trim();
  long vehiculo = atol(paramVehiculo->getValue());

  if (host.length() == 0 || host.length() >= sizeof(config.host) || vehiculo < 1) {
    Serial.println("[CFG] Datos del servidor invalidos. No se guardaron.");
    return;
  }

  if (esHostLocalhost(host)) {
    Serial.println("[CFG] localhost no sirve desde la ESP. Usa la IP publica o dominio del servidor.");
    return;
  }
  strlcpy(config.host, host.c_str(), sizeof(config.host));
  config.vehiculoId = (int)vehiculo;
  guardarConfiguracion();
  imprimirConfiguracion();
  reiniciarWebSocket();
}

void configurarWiFiManager() {
  wm.setDebugOutput(false);
  wm.setConfigPortalBlocking(false);
  wm.setConnectTimeout(TIMEOUT_CONEXION_S);
  wm.setConfigPortalTimeout(0);
  wm.setAPStaticIPConfig(IPAddress(192, 168, 4, 1),
                         IPAddress(192, 168, 4, 1),
                         IPAddress(255, 255, 255, 0));
  wm.setTitle("Excavadora IoT");
  wm.setMinimumSignalQuality(20);
  wm.setRemoveDuplicateAPs(true);
  wm.setAPCallback(alEntrarEnModoConfiguracion);
  wm.setSaveConfigCallback(alGuardarConfiguracion);
  configurarParametrosPortal();
}

void iniciarConexion() {
  String redGuardada = WiFi.SSID();
  if (redGuardada.length() > 0) {
    Serial.print("[WIFI] Credenciales guardadas para la red: "); Serial.println(redGuardada);
    Serial.println("[WIFI] Intentando conectar...");
  } else {
    Serial.println("[WIFI] No hay credenciales guardadas.");
  }

  bool conectado = wm.autoConnect(nombreDispositivo.c_str(), PASSWORD_AP);
  if (conectado) {
    portalActivo = false;
    estabaConectado = true;
    WiFi.setAutoReconnect(true);
    Serial.println("[WIFI] *** CONEXION EXITOSA ***");
    imprimirInfoConexion();
    iniciarWebSocket();
  }
}

void borrarCredencialesYReiniciar(const char* motivo) {
  actualizarSalidas(0);
  Serial.println();
  Serial.print("[RESET] Solicitud: "); Serial.println(motivo);
  Serial.println("[RESET] Borrando credenciales Wi-Fi guardadas...");

  wm.resetSettings();
  ESP.eraseConfig();

  Serial.println("[RESET] Credenciales borradas. Reiniciando...");
  Serial.flush();
  delay(500);
  ESP.restart();
}

void revisarBotonReset() {
  unsigned long ahora = millis();
  bool presionado = (digitalRead(PIN_RESET) == LOW);

  if (presionado) {
    ultimaLecturaBaja = ahora;
    if (!pulsando) {
      pulsando = true;
      inicioPulsacion = ahora;
      segundosAvisados = 0;
      Serial.println("[BOTON] Pulsacion detectada. Manten 5 segundos para restablecer...");
    }
    unsigned long transcurrido = ahora - inicioPulsacion;
    unsigned long segundos = transcurrido / 1000;
    if (segundos > segundosAvisados && transcurrido < TIEMPO_RESET_MS) {
      segundosAvisados = segundos;
      Serial.print("[BOTON] "); Serial.print(segundos);
      Serial.print(" / "); Serial.print(TIEMPO_RESET_MS / 1000); Serial.println(" s");
    }
    if (transcurrido >= TIEMPO_RESET_MS) {
      borrarCredencialesYReiniciar("Boton fisico (GPIO4) mantenido 5 segundos");
    }
  } else if (pulsando && (ahora - ultimaLecturaBaja) > ANTIREBOTE_MS) {
    pulsando = false;
    Serial.println("[BOTON] Soltado antes de 5 s. Restablecimiento cancelado.");
  }
}

void procesarLineaSerie(String linea) {
  linea.trim();
  if (linea.length() == 0) return;

  char comando = toupper(linea.charAt(0));
  String argumento = linea.substring(1);
  argumento.trim();

  switch (comando) {
    case 'H':
      if (argumento.length() == 0 || argumento.length() >= sizeof(config.host)) {
        Serial.println("[CFG] Uso: H192.168.1.50"); return;
      }
      if (esHostLocalhost(argumento)) {
        Serial.println("[CFG] localhost no sirve desde la ESP. Usa la IP publica o dominio del servidor.");
        return;
      }
      strlcpy(config.host, argumento.c_str(), sizeof(config.host));
      break;

    case 'V': {
      long v = argumento.toInt();
      if (v != VEHICULO_POR_DEFECTO) {
        Serial.println("[CFG] Este firmware esta fijado al vehiculo 1. Usa V1.");
        return;
      }
      config.vehiculoId = VEHICULO_POR_DEFECTO;
      break;
    }

    case '?':
      imprimirConfiguracion();
      imprimirInfoConexion();
      return;

    default:
      Serial.println("[CFG] Comandos: R | H<host> | V<id> | ?");
      return;
  }

  guardarConfiguracion();
  imprimirConfiguracion();
  reiniciarWebSocket();
}

void revisarMonitorSerie() {
  while (Serial.available() > 0) {
    char c = Serial.read();

    if ((c == 'R' || c == 'r') && lineaSerie.length() == 0) {
      borrarCredencialesYReiniciar("Letra R recibida por Monitor Serie");
    }

    if (c == '\n' || c == '\r') {
      if (lineaSerie.length() > 0) {
        procesarLineaSerie(lineaSerie);
        lineaSerie = "";
      }
    } else if (lineaSerie.length() < 80) {
      lineaSerie += c;
    }
  }
}

void detectarCambiosDeConexion() {
  bool conectado = (WiFi.status() == WL_CONNECTED);

  if (conectado && !estabaConectado) {
    portalActivo = false;
    Serial.println("[WIFI] *** CONEXION ESTABLECIDA ***");
    imprimirInfoConexion();
    iniciarWebSocket();
  } else if (!conectado && estabaConectado) {
    Serial.println("[WIFI] Conexion Wi-Fi perdida! Se intentara recuperar...");
    detenerTodo("Wi-Fi perdido");
    detenerWebSocket();
  }
  estabaConectado = conectado;
}

void gestionarReconexion() {
  if (WiFi.status() == WL_CONNECTED || portalActivo) return;

  unsigned long ahora = millis();
  if (ahora - ultimoIntentoReconexion < INTERVALO_RECONEXION_MS) return;
  ultimoIntentoReconexion = ahora;

  Serial.print("[WIFI] Sin conexion (");
  Serial.print(describirEstado(WiFi.status()));
  Serial.println("). Reintentando...");
  WiFi.reconnect();
}

void gestionarReintentoPortal() {
  if (!portalActivo) return;
  if (WiFi.SSID().length() == 0) return;
  if (millis() - inicioPortal < REINTENTO_PORTAL_MS) return;

  Serial.println("[PORTAL] Sin configuracion nueva. Reintentando la red guardada...");
  wm.stopConfigPortal();
  portalActivo = false;
  iniciarConexion();
}

void reportarEstadoPeriodico() {
  unsigned long ahora = millis();
  if (ahora - ultimoReporte < INTERVALO_REPORTE_MS) return;
  ultimoReporte = ahora;

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[ESTADO] Wi-Fi '"); Serial.print(WiFi.SSID());
    Serial.print("' | IP "); Serial.print(WiFi.localIP());
    Serial.print(" | RSSI "); Serial.print(WiFi.RSSI());
    Serial.print(" dBm | WebSocket: ");
    Serial.println(wsConectado ? "CONECTADO" : "DESCONECTADO");
  } else if (portalActivo) {
    Serial.print("[ESTADO] Portal activo: "); Serial.print(nombreDispositivo);
    Serial.println(" -> http://192.168.4.1");
  } else {
    Serial.print("[ESTADO] "); Serial.println(describirEstado(WiFi.status()));
  }
}

void setup() {
  pinMode(PIN_DATA, OUTPUT);
  pinMode(PIN_CLOCK, OUTPUT);
  pinMode(PIN_LATCH, OUTPUT);
  actualizarSalidas(0);

  pinMode(PIN_RESET, INPUT_PULLUP);

  Serial.begin(BAUDIOS_SERIE);
  delay(300);

  WiFi.mode(WIFI_STA);
  nombreDispositivo = construirNombreDispositivo();
  WiFi.hostname(nombreDispositivo);

  imprimirInfoDispositivo();
  cargarConfiguracion();
  imprimirConfiguracion();
  Serial.println("Comandos Serie: R (reset Wi-Fi) | H<host> | V<id> | ?");
  Serial.println("Boton: D2 (GPIO4) a GND durante 5 s para restablecer el Wi-Fi.");

  configurarWiFiManager();
  iniciarConexion();
}

void loop() {
  revisarMonitorSerie();
  revisarBotonReset();

  if (portalActivo) {
    wm.process();
  }

  procesarParametrosPendientes();
  detectarCambiosDeConexion();

  if (wsIniciado && WiFi.status() == WL_CONNECTED) {
    ws.loop();
  }

  revisarFinDeMovimiento();
  gestionarReconexion();
  gestionarReintentoPortal();
  reportarEstadoPeriodico();
}
