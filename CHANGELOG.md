# Changelog

Versiones según [SemVer](https://semver.org/lang/es/). Mientras la versión sea
`0.x`, la API nueva puede cambiar entre versiones menores; los endpoints
anteriores al chat bidireccional (`/send-*`, `/status`, `/queue/*`, `/groups`,
`/health`) **no**: su contrato está congelado en `test/golden/`.

## [0.11.3] — 2026-12-10

### Corregido

- **Llegaban mensajes vacíos.** Una reacción, una edición o un borrado, el
  encabezado de un álbum de fotos o el intercambio de claves de un grupo se
  guardaban y salían por el webhook como un mensaje con `text` y `media` en
  `null`. Ahora se descartan en el adaptador. Las fotos de un álbum siguen
  llegando, una por mensaje; una ubicación o un contacto también, aunque el
  servicio todavía no lea su contenido.

## [0.11.2] — 2026-12-01

### Corregido

- **Se perdían los mensajes recibidos durante una caída.** Baileys emite los
  mensajes con atributo `offline` como `messages.upsert` de tipo `append`, y
  el adaptador sólo aceptaba `notify`: todo lo que llegaba mientras el
  servicio estaba parado o desconectado se confirmaba y se descartaba. Ahora
  entran al reconectar, con `at` = la hora original. Puede llegar como
  ráfaga: un agente que no deba contestar pedidos viejos filtra por `at`.

## [0.11.1] — 2026-12-01

### Corregido

- **Los mensajes entrantes dejaban de llegar tras un corte largo.** Baileys
  7.0.0-rc13 no confirma los `<status>` (estados de contactos) y pide una sola
  tanda de 100 pendientes al conectar. Con más de 100 pendientes, el servidor
  retenía todo lo demás (mensajes en vivo incluidos) y cerraba la conexión
  cada ~50 min por el ack faltante. `lib/offline-drain.js` confirma cada
  `<status>` y sigue pidiendo tandas hasta `<ib><offline>`. Upstream:
  WhiskeySockets/Baileys#2954, PRs #2866 y #2926; se quita cuando una versión
  publicada los incluya.

## [0.11.0] — 2026-10-28

### Agregado

- `INBOUND_MEDIA_TYPES=all` descarga todo adjunto entrante (imagen, video,
  gif, audio, nota de voz, documento, sticker), incluidos tipos que se sumen
  después.

## [0.10.0] — 2026-10-27

### Agregado

- **Mandar audios.** `POST /conversations/:id/messages` con un `file`
  `audio/ogg` u `audio/opus` sale como **nota de voz** (`media.type:
  "voice"`); `audio/mpeg`, `audio/mp4`, `audio/aac` o `audio/x-m4a`, como
  **archivo de audio** (`"audio"`). El puerto suma
  `{audio: {data, mimetype}, ptt?}`. MCP: `send_file` acepta `.ogg`, `.opus`,
  `.mp3`, `.m4a` y `.aac`.
- **Recibir audios (y otros adjuntos).** `INBOUND_MEDIA_TYPES` (p. ej.
  `voice,audio`) hace que la captura baje el archivo apenas llega el mensaje,
  a `MEDIA_DIR`, con tope `INBOUND_MEDIA_MAX_MB`. El webhook sale después de la
  descarga. `media.available` dice si está; el archivo se pide con
  `GET /conversations/:id/messages/:messageId/media`. La retención del chat
  borra los archivos de los mensajes purgados. MCP: `download_media` lo guarda
  en disco y devuelve la ruta.
- **Llamadas.** WhatsApp Web no puede hacer ni atender llamadas. En cambio,
  `POST /conversations/:id/call-link` manda un link de llamada de voz o video
  que el contacto toca para llamar al número, y las llamadas entrantes quedan
  en la conversación como un mensaje con `call: {type: "voice"|"video"}`. MCP:
  `send_call_link`.

### Cambiado

- Un `audio/mpeg`, `audio/mp4`, `audio/aac` o `audio/x-m4a` antes salía como
  documento; ahora sale como audio. **Un audio con `caption` es 400**
  (WhatsApp no muestra caption en audio): mandá el texto en otro mensaje. Otro
  audio (p. ej. `audio/wav`) sigue saliendo como documento.

### Seguridad

- El archivo servido nunca repite un mimetype que un navegador pueda ejecutar:
  sale como `application/octet-stream`, siempre como descarga, con `nosniff` y
  CSP `sandbox`.
- La descarga es por stream y se corta al pasar el tope, aunque el tamaño
  declarado mienta; a lo sumo dos a la vez, y cada una se aborta a los 60 s
  (el mensaje se avisa igual, sin archivo).
- `download_media` usa por defecto un directorio temporal privado (0700) y
  reemplaza, sin seguir, un symlink en el nombre destino.
- Un link de llamada reserva su lugar en el tope mientras WhatsApp responde:
  pedidos simultáneos no pueden pasarlo.

## [0.9.0] — 2026-10-26

### Corregido

- **Los adjuntos entrantes quedaban sin datos.** Un audio, una foto o un
  documento recibidos se guardaban con `text` y todos los campos de media en
  `NULL`: no se sabía ni qué tipo de archivo era. Ahora `message.media` trae
  `{type, name, mimetype, size}` en `GET /conversations/:id/messages`, en el
  webhook y en el MCP. `type`: `image`, `video`, `gif`, `audio`, `voice` (nota
  de voz), `document` o `sticker`. Sólo metadatos: los bytes no se descargan.
- El texto y el adjunto se leen también cuando WhatsApp los envuelve: documento
  con epígrafe, foto de "ver una vez" y mensajes de chats temporales.

### Sin cambios

- Lo recibido antes de esta versión queda como estaba (`media: null`).
- El puerto `InboundMessage` suma el campo `media` (opcional); `MemoryTransport`
  lo acepta en `receive()`.

## [0.8.0] — 2026-10-16

### Agregado

- **Video y GIF animado en las respuestas.** `POST /conversations/:id/messages`
  con un `file` `video/mp4` sale como **video** (`media.type: "video"`); con
  el campo `gifPlayback=true`, como **GIF animado**, en loop y sin sonido
  (`media.type: "gif"`). WhatsApp no tiene GIF nativo: el consumidor manda el
  mp4 (H.264, `yuv420p`, lados pares, sin audio); el servicio no convierte.
- `gifPlayback=true` sin un mp4, o con un valor que no sea `true`/`false`,
  responde 400 `invalid_request` con un mensaje que dice qué mandar.
- El puerto `ChatTransport` suma el contenido
  `{video: {data, mimetype}, caption?, gifPlayback?}`.
- MCP: `send_file` acepta `.mp4` y el argumento `gif_playback`.

### Sin cambios

- Un `image/gif` sin `gifPlayback` sigue saliendo como documento, igual que
  en 0.7.0. Las imágenes y los documentos no cambian.

## [0.7.0] — 2026-10-16

### Corregido

- **La sesión de WhatsApp ya no se destruye con el disco lleno.** Incidente
  del 2026-10-16: el disco llegó al 100 % y la escritura de Baileys dejó
  `creds.json` cortado en 4096 bytes en una instancia y vacío en la otra; los
  dos números quedaron desvinculados. El almacén de sesión es propio
  (`lib/session-store.js`), con el mismo formato de archivos:
  - escritura atómica (temporal + `fsync` + `rename`): un guardado puede
    fallar, pero nunca deja un archivo cortado;
  - `creds.json.bak` con la última versión válida (hardlink, sin costo de
    espacio), usado y restaurado si `creds.json` es ilegible al arrancar;
  - escrituras serializadas por archivo;
  - un guardado de credenciales que falla se loguea en vez de tirar abajo el
    proceso.

## [0.6.0] — 2026-10-13

### Agregado

- **"Escribiendo…":** `POST /conversations/:id/typing` con `composing` (TTL de
  1 a 120 s, renovado cada 8 s por el servicio) o `paused`. Se corta solo al
  vencer el TTL o al enviarse un mensaje a esa conversación.
- **Tildes azules:** `POST /conversations/:id/receipts {upToSeq}` marca como
  leídos en el canal los mensajes entrantes hasta ese `seq`, cada uno una vez.
- El puerto `ChatTransport` gana dos métodos **opcionales**, `setTyping` y
  `markRead`, anunciados por `capabilities()`. Sin soporte: 501.

## [0.5.0] — 2026-10-07

### Agregado

- **Los agentes pueden iniciar conversaciones** (`POST /conversations` con
  scope `agent`), opt-in con `AGENT_OPEN_CONVERSATIONS=true`. Tope por hora
  compartido por todos los agentes de la instancia (`AGENT_OPEN_PER_HOUR`,
  10) con 429 + `retryAfterSeconds`; reabrir una existente no cuenta.
- Cada conversación registra `openedBy`: el principal que la abrió, o `null`
  si la creó un mensaje entrante.

### Cambiado

- **Escribirle a un contacto que nunca escribió va por el carril `bulk`**,
  con el pacing del masivo. El carril `conversation` queda para responder a
  quien escribió.
- La conversación pública gana el campo `openedBy`. `chat.db` se migra en el
  lugar.

## [0.4.0] — 2026-10-06

### Agregado

- **Los agentes pueden enviar imágenes y archivos:** `POST
  /conversations/:id/messages` acepta multipart con `file` y `caption`. JPEG,
  PNG y WebP salen como imagen; el resto, como documento. `CHAT_MAX_MEDIA_MB`
  (16) con 413 si se supera.
- **MCP `send_file`**, restringida a `WA_MCP_FILES_DIR`.

### Cambiado

- Cada mensaje (lectura y webhook) gana el campo `media`: `null`, o
  `{type, name, mimetype, size}`. `chat.db` se migra en el lugar.

## [0.3.0] — 2026-10-06

Listo para conectar consumidores conversacionales. **Validado contra WhatsApp real**
(recibir, notificar por webhook y responder) en una instancia de prueba.

### Agregado

- **Scope `agent`:** ve y responde todas las conversaciones sin grants, pero no
  administra ni usa los endpoints de envío masivo. El rol genérico para un
  consumidor conversacional.
- **Servidor MCP** (`packages/mcp`): adaptador para agentes por stdio, sin
  dependencias nuevas.
- **Agente de referencia** (`examples/claude-agent`): webhook → `claude -p` →
  respuesta, como ejemplo de consumidor completo.
- **`INBOUND_GROUPS`** (default `false`): los mensajes de grupos se descartan
  antes de guardarse, así ningún consumidor los recibe ni los contesta.
- `InboundMessage.kind`: `"direct"` o `"group"`.

### Seguridad

- Los webhooks ya no siguen redirecciones: un 3xx es una entrega fallida.
- **Los grupos quedan fuera por default.** En la primera prueba real, un
  agente le respondió a un grupo de trabajo del que el número formaba parte.

### Limitaciones conocidas

- No hay lista de chats habilitados: cualquiera que escriba al número llega al
  consumidor, que es quien decide a quién atiende.
- No hay media entrante: de un adjunto llega sólo su texto.

### Documentación

- Detalles del contrato del webhook en `AGENTS.md` (§ Detalles del contrato
  del webhook): nombres exactos de headers, unidad del timestamp, tolerancia
  a cargo del receptor, dedup de `message.updated`, ausencia de eco de mensajes
  propios y de media.

## [0.2.0] — 2026-10-06

Chat bidireccional: un agente puede leer los mensajes que llegan a una
conversación y responder dentro de ella. Diseño en
`docs/superpowers/specs/2026-09-01-chat-bidireccional-design.md`; contrato para
consumidores en `AGENTS.md`.

**Todavía no probado contra WhatsApp real.** Validado con tests contra dobles
de Baileys y con arranques reales sin sesión.

### Agregado

- **Contrato congelado (F0).** `test/golden/`: formas de respuesta, `job_id`,
  resolución de targets, errores y pacing de los endpoints existentes.
- **Puerto de transporte (F1).** `ChatTransport` con dos adaptadores:
  `BaileysTransport` (único lugar que conoce los JID) y `MemoryTransport`.
  Direcciones `whatsapp:+<E.164>`, `whatsapp:group:<id>`, `whatsapp:lid:<id>`.
- **Captura de entrantes (F2).** `chat.db`, opt-in con `INBOUND_CAPTURE=true`.
  Dedup por id del proveedor; un mensaje que no se pudo descifrar se completa
  en su mismo `seq` cuando llega el reintento.
- **Credenciales por consumidor (F3).** `POST/GET/DELETE /principals`, scopes
  `all` y `conversations`, grants por conversación. Los endpoints anteriores
  piden scope `all`.
- **Lectura (F4).** `GET /conversations` (con `unread`),
  `GET /conversations/:id/messages` con cursor guardado en el servidor y
  `gap` declarado cuando la retención purgó historial, `POST .../read`.
  `CHAT_RETENTION_DAYS` (90).
- **Respuesta (F5).** `POST /conversations/:id/messages` por el carril
  `conversation`: adelanta a los envíos masivos sin acortar su pacing, piso
  humano de 1,5–4 s, tope de 20 respuestas/min por conversación (429).
- **Webhook (F4b).** `POST/GET/DELETE /subscriptions`; entrega firmada con
  HMAC-SHA256, reintentos 1/5/25 s y recuperación por cursor.

### Cambiado

- `queue.db` gana la columna `lane`; los archivos existentes se migran solos al
  arrancar y sus jobs quedan en el carril `bulk`.
- `chat.db` se abre siempre (la API de chat la necesita aunque la captura esté
  apagada).

### Corregido

- Un nombre de grupo que no se resuelve hace fallar el job en vez de darse por
  enviado a un destinatario vacío.
- `disconnect()` ya no se deshace por un reconectar pendiente.

### Seguridad

- Los scopes sólo se aplican con `API_KEY` seteada.
- Los webhooks hacen POST a la URL que registre cualquier key, incluidas
  direcciones internas. Pendiente: no seguir redirecciones.

## [0.1.0] — 2026-08-27

Primera versión publicable: API HTTP de envío sobre Baileys v7, cola
persistente en SQLite, autenticación por API key, `/health` y Dockerfile.

[0.7.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nahuel893/whatsapp-service/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/nahuel893/whatsapp-service/releases/tag/v0.1.0
