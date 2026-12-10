# WhatsApp Service — Contexto del Proyecto

> Briefing técnico para agentes (humanos o IA) que tomen operación del servicio sin sesión previa.

---

## Descripción

Abstracción genérica de Baileys (WhatsApp Web) como API HTTP standalone. Cualquier aplicación del sistema puede enviar mensajes, imágenes y archivos de WhatsApp sin tener que manejar la conexión Baileys directamente.

**NO** incluye lógica de agente, allowlist, dedup, ni forwarding de mensajes entrantes — eso queda del lado del consumidor.

> En curso: chat bidireccional (`docs/superpowers/specs/2026-09-01-chat-bidireccional-design.md`).
> Desde F2 el servicio **puede guardar** los mensajes entrantes (`INBOUND_CAPTURE=true`,
> apagado por default), pero todavía no los entrega a nadie.

## Stack actual

- **Node.js** 20+
- **Express** 4.19 (HTTP API)
- **`@whiskeysockets/baileys` ^7.0.0-rc13** (post-upgrade — ver § Migración)
- **multer** (multipart/form-data para archivos)
- **pino** (logging JSON estructurado)
- **qrcode-terminal** (QR en consola para auth inicial)

## Estado y contexto

- **Puerto**: `127.0.0.1:3001` (HTTP, sin TLS). **Sólo esta máquina**: el drop-in
  `bind.conf` fija `HOST=127.0.0.1`, así no queda expuesto a la red local,
  Tailscale ni Docker. Verificar con `ss -ltn | grep 3001`
- **Repo**: `~/projects/whatsapp-service/`
- **Systemd**: `whatsapp-service.service` (user unit)
- **Número conectado**: el que se pareó por QR. `GET /status` lo devuelve
- **Branch actual**: `main` — `feat/baileys-v7-lid` ya se mergeó (fast-forward,
  2026-08-27). El repo todavía no tiene remote, así que nada está pusheado
- **Tag de rollback pre-v7**: `pre-baileys-v7-20260605-174520`
- **Backup de sesión pre-v7**: `session.bak-20260605-174520/`

## Migración Baileys 6.7.16 → 7.0.0-rc13 (2026-06-05)

### Por qué se hizo

WhatsApp completó la migración a **LID addressing** (Linked Identifiers) como identificador canónico de sesión Signal. La 6.x mandaba mensajes vía PN (`@s.whatsapp.net`) — el receptor buscaba la sesión por LID y no la encontraba → veía permanentemente "Esperando este mensaje. Esto puede demorar un poco." Los delays/warmup mitigaban throttling anti-spam pero no resolvían el problema de protocolo.

### Síntomas confirmados en logs (pre-fix)
- `attrs.to = "...@lid"` en mensajes salientes
- `PreKeyError: Invalid PreKey ID` masivo
- `MessageCounterError: Key used already or never filled`
- `Bad MAC Error` en libsignal `verifyMAC`
- `sent ack` con `error: "487"` (server rechazo por sesión inválida)

### Qué cambió en v7
- `WAMessageAddressingMode` enum con soporte real LID/PN dual
- `enableAutoSessionRecreation: true` **por default** — auto re-key en MAC failures
- `enableRecentMessageCache` para evitar decrypt loops
- Manejo correcto de `peer_recipient_pn` (mapping LID↔PN)
- Auto-retry receipts cuando un mensaje no se puede descifrar
- libsignal migrado de git a npm (rc11+) — elimina fallos environment-específicos en VPS Linux
- `printQRInTerminal` deprecado — QR se renderiza manual en `connection.update`

### Cambios en `lib/baileys.js`

```js
// ❌ ANTES (v6.7.16, roto):
sock = makeWASocket({
  version, auth: state,
  logger: pino({ level: "silent" }),          // ocultaba TODOS los errores Signal
  printQRInTerminal: config.printQR,
});

// ✅ DESPUÉS (v7, fix):
const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });

sock = makeWASocket({
  version,
  auth: {
    creds: state.creds,
    // CRÍTICO: makeCacheableSignalKeyStore mantiene coherencia de claves
    // Signal entre assertSessions + sendMessage. Sin esto: "Invalid PreKey
    // ID" floods + stale-session collisions.
    keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
  },
  logger: baileysLogger,
  // printQRInTerminal removido: deprecado en v7. QR se renderiza en
  // connection.update handler con qrcode-terminal manualmente.
});
```

### Re-pair vía QR

Durante el upgrade se hizo **reset completo de sesión**. La sesión vieja (con prekeys/sessions formato v6.7.16 incompatibles con LID) está en `session.dead-{hora}/`. El re-pair generó prekeys frescos con formato v7.

---

## Estructura del repo

```
whatsapp-service/
├── index.js                  # Express server, mounts routes, shutdown ordenado
├── lib/
│   ├── baileys.js            # Connection manager (createManager) — MODIFICADO para v7
│   ├── api.js                # Routes HTTP + handlers por tipo de job
│   ├── transport/            # Puerto ChatTransport (F1 del chat bidireccional)
│   │   ├── contract.js       # Typedefs del puerto + assertTransport()
│   │   ├── baileys.js        # Adaptador WhatsApp: único lugar que conoce los JID
│   │   └── memory.js         # Adaptador sin red; segundo implementador del puerto
│   ├── auth.js               # Middleware de API key
│   ├── job-store.js          # Persistencia de la cola (node:sqlite)
│   ├── conversation-store.js # Conversaciones + mensajes entrantes (chat.db, F2)
│   ├── inbound-capture.js    # Transporte → almacén; opt-in con INBOUND_CAPTURE
│   ├── message-queue.js      # Cola persistente con delay/warmup
│   ├── session-store.js      # useMultiFileAuthState wrapper (official Baileys)
│   └── config.js             # Env vars + getters
├── test/                     # node:test — sin dependencias de testing
│   └── golden/               # Contrato congelado (F0). NO se editan para ponerlos en verde
├── Dockerfile                # Imagen node:24-slim
├── session/                  # Auth state actual (gitignored)
├── session.bak-*/            # Backups previos (gitignored)
├── session.dead-*/           # Sesiones invalidadas (gitignored)
├── data/                     # queue.db — base SQLite de la cola (gitignored)
├── package.json              # Baileys ^7.0.0-rc13
├── CLAUDE.md                 # symlink → AGENTS.md
└── AGENTS.md                 # Este archivo
```

⚠️ `.gitignore` usa el patrón `session*/`, que cubre `session/`, `session.bak-*/`
y `session.dead-*/` de una sola vez. **No lo angostes.**

### Tests

```bash
npm test        # node --test 'test/**/*.test.js'
```

Corren sin red y sin WhatsApp: los tests de API levantan Express contra un doble
de Baileys que registra los envíos en vez de mandarlos. No hay framework de
testing instalado — todo es `node:test`, built-in.

⚠️ **`test/golden/` es el contrato con los consumidores actuales** (formas de
respuesta, `job_id`, resolución de targets, errores, pacing de la cola). Si un
cambio los pone en rojo, ese cambio rompe a alguien: se arregla el código, no el
test. Sólo se editan cuando el cambio de contrato es una decisión explícita
anotada en `docs/superpowers/specs/2026-09-01-chat-bidireccional-design.md`.

---

## Config

Toda la configuración entra por variables de entorno, así el mismo código corre
bajo systemd, Docker o `node index.js` pelado. Si existe un `.env` en la raíz,
Node lo carga solo (`process.loadEnvFile()`, sin dependencia).

| Variable | Default | Qué hace |
|---|---|---|
| `PORT` | `3001` | Puerto HTTP |
| `HOST` | `0.0.0.0` | Interfaz de bind. `127.0.0.1` lo restringe a esta máquina |
| `API_KEY` | *(vacío)* | Secreto compartido. **Vacío = API abierta** |
| `SESSION_DIR` | `./session` | Claves de auth de WhatsApp |
| `DATA_DIR` | `./data` | Estado del servicio (base de la cola) |
| `QUEUE_DB_PATH` | `$DATA_DIR/queue.db` | Archivo SQLite de la cola |
| `QUEUE_RETENTION_DAYS` | `30` | Días de jobs terminados que se conservan |
| `INBOUND_CAPTURE` | `false` | `true` persiste los mensajes entrantes en `chat.db`. **Escribe a disco todos los chats del número** |
| `INBOUND_GROUPS` | `false` | `true` también captura mensajes de **grupos**. Apagado, un mensaje de grupo se descarta antes de guardarse: ningún consumidor lo ve ni lo puede contestar |
| `CHAT_DB_PATH` | `$DATA_DIR/chat.db` | Archivo SQLite de conversaciones, mensajes, principals y grants |
| `CHAT_RETENTION_DAYS` | `90` | Días de historial de conversación. Lo purgado se reporta como `gap` |
| `INBOUND_MEDIA_TYPES` | *(vacío)* | Tipos de adjunto entrante cuyo **archivo** se descarga, separados por coma (`voice,audio`, `image`, `document`…), o `all` para todos. Vacío = sólo metadatos |
| `INBOUND_MEDIA_MAX_MB` | `16` | Un adjunto entrante más grande no se guarda |
| `MEDIA_DIR` | `$DATA_DIR/media` | Archivos descargados. Se borran cuando la retención purga su mensaje |
| `CONVERSATION_MIN_DELAY_MS` / `MAX` | `1500` / `4000` | Piso humano entre una respuesta y el envío anterior |
| `CONVERSATION_MAX_PER_MINUTE` | `20` | Respuestas por conversación por minuto; más allá, 429 |
| `CHAT_MAX_MEDIA_MB` | `16` | Tamaño máximo de un archivo en una respuesta; más grande, 413 |
| `AGENT_OPEN_CONVERSATIONS` | `false` | `true` deja que el scope `agent` abra conversaciones con contactos que nunca escribieron |
| `AGENT_OPEN_PER_HOUR` | `10` | Conversaciones nuevas por hora que pueden abrir **todos** los agentes de la instancia juntos; más allá, 429 |
| `MESSAGE_QUEUE_MIN_DELAY_MS` | `60000` | Piso del delay entre envíos |
| `MESSAGE_QUEUE_MAX_DELAY_MS` | `120000` | Techo del delay entre envíos |
| `WHATSAPP_WARMUP_MS` | `0` | Espera tras `connection: open` antes del primer envío |
| `PRINT_QR` | `false` | Imprime el QR de pareo en los logs |
| `LOG_LEVEL` / `BAILEYS_LOG_LEVEL` | `info` / `warn` | Verbosidad |

### Autenticación

Todos los endpoints menos `/health` piden la key cuando `API_KEY` está seteada,
en cualquiera de los dos headers:

```bash
curl -H "x-api-key: $API_KEY" localhost:3001/status
curl -H "Authorization: Bearer $API_KEY" localhost:3001/status
```

⚠️ **Con `API_KEY` vacía no hay autenticación**: cualquiera que alcance el puerto
manda mensajes de WhatsApp desde este número. El servicio lo avisa al arrancar.
Dejala vacía sólo si el puerto está restringido a una red de confianza.

Para activarla:

```bash
KEY=$(openssl rand -hex 32)
cat > ~/.config/systemd/user/whatsapp-service.service.d/auth.conf <<EOF
[Service]
Environment=API_KEY=$KEY
EOF
systemctl --user daemon-reload && systemctl --user restart whatsapp-service.service
echo "$KEY"   # guardalo: los consumidores lo necesitan
```

⚠️ Activarla **rompe a todo consumidor que no mande el header** — el reporter de
el pipeline de reportes incluido. Actualizá los consumidores en la misma pasada.

### Config via systemd drop-ins

`~/.config/systemd/user/whatsapp-service.service.d/`:

| Archivo | Variables | Notas |
|---|---|---|
| `fast.conf` | `MESSAGE_QUEUE_MIN_DELAY_MS`, `MAX`, `WHATSAPP_WARMUP_MS` | Default actual: `0/0/0` (modo test rápido). Para producción → `90000/180000/120000` |
| `diagnostics.conf` | `BAILEYS_LOG_LEVEL` | `silent`/`warn`/`debug`. Actual: `debug`. Para producción estable: `warn` |
| `qr.conf` | `PRINT_QR=true` | Activo actualmente. Quitar cuando esté pareado y estable |
| `capture.conf` | `INBOUND_CAPTURE=true`, `INBOUND_GROUPS=false`, `INBOUND_MEDIA_TYPES=all`, `INBOUND_MEDIA_MAX_MB=100` | Desde v0.8.0 en producción (2026-10-20): guarda los chats entrantes del número (no los grupos) para que Claude Code los lea por el MCP `whatsapp`. Desde v0.11.0 baja **todo** adjunto de hasta 100 MB |
| `bind.conf` | `HOST=127.0.0.1` | **No sacar**: sin esto el servicio escucha en todas las interfaces y, sin `API_KEY`, cualquiera en la red manda WhatsApp desde este número |
| `prod.conf` | `WorkingDirectory`, `ExecStart`, `DATA_DIR` | Producción corre desde un worktree fijado (`~/projects/work/whatsapp-service-worktrees/prod`), no desde la carpeta de desarrollo. `DATA_DIR` apunta al `data/` original para conservar `queue.db` |

Comandos:
```bash
# editar
$EDITOR ~/.config/systemd/user/whatsapp-service.service.d/fast.conf

# aplicar sin restart (cambios NO se aplican hasta restart)
systemctl --user daemon-reload

# aplicar con restart
systemctl --user restart whatsapp-service.service
```

✅ **Reiniciar el service ya no pierde la cola.** Los jobs viven en SQLite: los que quedaron pendientes se reencolan solos en el próximo arranque.

### Volver a delays de producción

```bash
cat > ~/.config/systemd/user/whatsapp-service.service.d/fast.conf <<'EOF'
[Service]
Environment=MESSAGE_QUEUE_MIN_DELAY_MS=90000
Environment=MESSAGE_QUEUE_MAX_DELAY_MS=180000
Environment=WHATSAPP_WARMUP_MS=120000
EOF
systemctl --user daemon-reload && systemctl --user restart whatsapp-service.service
```

---

## Endpoints HTTP

Todos piden la API key cuando está configurada, **menos `/health`**, que queda
abierto a propósito para que los health checks de Docker o del orquestador
funcionen sin credenciales.

| Método | Endpoint | Body | Response | Uso |
|---|---|---|---|---|
| GET | `/health` | — | `{status, uptimeSeconds, whatsapp{}, queue{}}` | Liveness. **Siempre 200 con el proceso vivo**, incluso con WhatsApp desconectado — sin credenciales |
| GET | `/status` | — | `{connected, phone, connectedAt}` | Estado de la sesión de WhatsApp |
| GET | `/queue/status` | — | `{pending, processing, minDelayMs, maxDelayMs, recent[]}` | Estado de cola (últimos 50 terminados) |
| GET | `/queue/job/:id` | — | `{ok, job{id, type, target, status, error, attempts, queuedAt, startedAt, finishedAt}}` | Confirmar la entrega de un `job_id`. **Sobrevive al restart** |
| POST | `/send-text` | JSON `{to, text}` | `{ok, queued, job_id}` | `to` requiere `@s.whatsapp.net` |
| POST | `/send-image` | multipart `to`, `caption`, `image` | `{success, queued, job_id}` | `to` = número sin sufijo, o `@g.us` para grupo |
| POST | `/send-file` | multipart `to`, `caption`, `file` | `{success, queued, job_id}` | Archivo a contacto (DM o grupo) |
| POST | `/send-file-dm` | multipart `to`, `caption`, `file` | `{ok, queued, job_id}` | DM file — más confiable que `/send-file` para individuales |

### Credenciales por consumidor (F3)

Cada consumidor puede tener su propia key, con uno de tres scopes:

| Scope | Conversaciones | Responder | Administración y `/send-*`, `/groups`, `/status`, `/queue/*` |
|---|---|---|---|
| `all` | todas | sí | sí — es la `API_KEY` compartida, o una key de operador |
| `agent` | **todas**, sin grants | sí | **no** (403) — el rol de un consumidor conversacional que atiende a quien escriba |
| `conversations` (default) | sólo las concedidas | sí | no (403) |

| Método | Endpoint | Body | Response | Scope |
|---|---|---|---|---|
| POST | `/principals` | JSON `{name, scope?}` | 201 `{ok, principal, key}` — **la key se muestra una sola vez** | all |
| GET | `/principals` | — | `{ok, principals[]}` (sin keys) | all |
| DELETE | `/principals/:id` | — | `{ok}` · 404 | all |
| POST | `/conversations` | JSON `{address}` (`whatsapp:+549…`, `whatsapp:group:<id>`) | 201/200 `{ok, conversation}` | all; `agent` si `AGENT_OPEN_CONVERSATIONS=true` |
| POST | `/conversations/:id/grants` | JSON `{principal_id}` | 201/200 `{ok}` · 404 | all |
| DELETE | `/conversations/:id/grants/:principalId` | — | `{ok}` · 404 | all |

### Lectura de conversaciones (F4)

Una key de agente ve sólo sus conversaciones concedidas; cualquier otra
responde **404**, igual que una inexistente. La key `all` ve todas.

| Método | Endpoint | Response |
|---|---|---|
| GET | `/conversations` | `{ok, conversations[{id, channel, address, createdAt, lastMessageAt, lastSeq, readSeq, unread}]}` — más reciente primero |
| GET | `/conversations/:id` | `{ok, conversation}` |
| GET | `/conversations/:id/messages?since=&limit=` | `{ok, messages[{id, seq, direction, author, text, status, at}], next, gap}` |
| POST | `/conversations/:id/read` | JSON `{seq}` → `{ok, readSeq}` |
| GET | `/conversations/:id/messages/:messageId/media` | El archivo de un adjunto entrante descargado, con su `Content-Type` · 404 `media_not_available` si no se bajó |

**El cursor lo guarda el servidor.** Sin `since`, la lectura arranca en el
marcador del principal: el agente lee, procesa, y marca con `POST .../read`
el `next` que recibió. Si se reinicia en el medio, retoma donde quedó. El
marcador sólo avanza. `since` explícito sirve para releer.

`gap: {from, to, reason: "retention"}` aparece cuando lo pedido ya se purgó: el
consumidor sabe exactamente qué contexto perdió. `status: "undecryptable"` es un
mensaje que WhatsApp no pudo descifrar todavía; si el reintento llega, el mismo
mensaje (mismo `seq`) pasa a `received` con su texto.

### Iniciar una conversación (agentes)

Con `AGENT_OPEN_CONVERSATIONS=true`, una key `agent` puede escribirle primero a
un contacto: bienvenidas, avisos, recordatorios.

```text
POST /conversations {"address": "whatsapp:+5490000000000"}
→ 201 {ok, conversation{id, …, openedBy}}   nueva
→ 200 {ok, conversation}                    ya existía (no cuenta para el tope)
→ 429 {ok:false, error:"rate_limited", retryAfterSeconds}
POST /conversations/:id/messages {"text": "…"}   (o multipart con file)
```

Resguardos contra el baneo, porque escribirle a quien no escribió es el envío
que más marca a un número:

- **Tope por hora compartido** por todos los agentes de la instancia
  (`AGENT_OPEN_PER_HOUR`). Protege al número, no a cada agente.
- **El primer mensaje va por el carril `bulk`**, con el pacing del masivo. La
  regla general: el carril `conversation` es para **responder** a quien
  escribió. Apenas el contacto contesta, las respuestas pasan solas al carril
  rápido.
- **Auditoría:** `openedBy` dice qué principal abrió cada conversación
  (`null` si la creó un mensaje entrante).

### Responder (F5)

| Método | Endpoint | Body | Response |
|---|---|---|---|
| POST | `/conversations/:id/messages` | JSON `{text}` (1–4096) | **202** `{ok, message{…, direction:"out", status:"queued"}, job_id}` · 429 `{ok, error:"rate_limited", retryAfterSeconds}` |
| POST | `/conversations/:id/messages` | multipart `file` + `caption` opcional + `gifPlayback` opcional | igual; 413 `file_too_large` si supera `CHAT_MAX_MEDIA_MB` |

**Archivos, imágenes, video y GIF:** cómo sale cada archivo depende de su
mimetype, y queda en `media.type`:

| Mimetype | `gifPlayback` | Sale como | `media.type` |
|---|---|---|---|
| `image/jpeg`, `image/png`, `image/webp` | — | imagen, se ve en el chat | `image` |
| `video/mp4` | ausente o `false` | video, se reproduce en el chat | `video` |
| `video/mp4` | `true` | **GIF animado**: en loop y sin sonido | `gif` |
| `audio/ogg`, `audio/opus` | — | **nota de voz** (sale como `audio/ogg; codecs=opus`, `ptt`) | `voice` |
| `audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/x-m4a` | — | archivo de audio con reproductor | `audio` |
| cualquier otro (incluido `image/gif` y `audio/wav`) | — | documento con su nombre | `document` |

WhatsApp no tiene GIF nativo: un GIF animado es un mp4 con `gifPlayback`. El
servicio no convierte; el consumidor manda el mp4 (H.264, `yuv420p`, lados
pares, sin audio, p. ej. `ffmpeg -i a.gif -movflags faststart -pix_fmt yuv420p
-vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" -an a.mp4`). `gifPlayback=true` con
otro tipo, o sin archivo, es 400 `invalid_request`; un valor que no sea
`true`/`false`, también. Un `image/gif` sin flag sigue saliendo como documento,
como antes.

**Audio:** WhatsApp no muestra caption en un audio, así que un audio con
`caption` es 400 `invalid_request`: el texto va en otro mensaje. Para que
llegue como nota de voz, el archivo tiene que ser ogg/opus de verdad (p. ej.
`ffmpeg -i a.mp3 -c:a libopus -b:a 32k -ac 1 nota.ogg`); el servicio no
convierte.

Todos van por el mismo carril y cuentan para el mismo tope. Los bytes viajan en
la cola y se borran al enviarse; la transcripción guarda sólo
`media: {type, name, mimetype, size}`.

```bash
curl -X POST localhost:3001/conversations/$CONV/messages -H "x-api-key: $KEY" \
  -F "file=@anim.mp4;type=video/mp4" -F "gifPlayback=true" -F "caption=¡Listo!"
```

```bash
curl -X POST localhost:3001/conversations/$CONV/messages -H "x-api-key: $KEY" \
  -F "file=@presupuesto.pdf" -F "caption=Te paso el presupuesto"
```

La respuesta entra a la transcripción como `queued` y pasa a `sent` o `error`.
Va por el **carril `conversation`** de la cola:

- **Adelanta a los envíos masivos.** Si un informe está esperando su delay de
  90 s, la respuesta sale antes; el informe después reinicia su delay completo,
  así el espaciado del masivo nunca se acorta.
- **Ritmo humano:** 1,5–4 s desde el envío anterior, no instantáneo.
- **Tope por conversación:** 20/min. Frena a un agente en loop antes de que
  inunde a un cliente — que es lo que hace marcar un número como bot.
- **Con WhatsApp caído se acepta igual** y sale cuando vuelve (espera hasta
  5 min; después queda en `error`).

### "Escribiendo…" y tildes azules

| Método | Endpoint | Body | Response |
|---|---|---|---|
| POST | `/conversations/:id/typing` | `{"state": "composing", "ttlSeconds": 1–120}` (default 60) | `{ok, state, expiresAt}` |
| POST | `/conversations/:id/typing` | `{"state": "paused"}` | `{ok, state:"paused", expiresAt:null}` |
| POST | `/conversations/:id/receipts` | `{"upToSeq": n}` | `{ok, receipted}` — cuántos mensajes recibieron tildes ahora |

- **Escribiendo…:** WhatsApp lo apaga solo a los ~10–25 s, así que el
  servicio lo **renueva cada 8 s** hasta que vence el `ttlSeconds`, llega
  `paused`, o sale un mensaje a esa conversación (lo que pase primero). Pensado
  para cubrir un turno largo del agente: `composing` al tomar el mensaje, y la
  respuesta lo corta sola.
- **Tildes azules:** marcan como leídos en WhatsApp los mensajes entrantes
  hasta `upToSeq`, cada uno una sola vez. Son independientes del marcador del
  servidor (`POST .../read`): los tildes se mandan al **tomar** el mensaje y el
  marcador se mueve al **terminar**.
- Ninguno de los dos es un mensaje: no pasan por la cola ni cuentan para el
  tope de respuestas. Mismos permisos que leer y responder (404 sin grant). Un
  canal que no los soporte responde 501 `not_supported`.

### Llamadas

WhatsApp Web (Baileys) **no puede hacer ni atender llamadas**: no maneja audio
en tiempo real. Lo que el servicio ofrece:

| Método | Endpoint | Body | Response |
|---|---|---|---|
| POST | `/conversations/:id/call-link` | `{"type": "voice"\|"video", "text"?}` (default `voice`) | **202** `{ok, link, message, job_id}` · 502 `call_link_failed` · 501 `not_supported` |

- **Link de llamada:** el servicio pide a WhatsApp un link
  (`https://call.whatsapp.com/voice/…`) y lo manda como respuesta, con el
  `text` opcional adelante. El contacto lo toca y llama a este número; **se
  atiende desde el teléfono**. Cuenta como una respuesta más: mismo carril,
  mismo tope.
- **Llamadas entrantes:** con `INBOUND_CAPTURE=true`, cada llamada que entra
  queda en la conversación como un mensaje con `text: null` y
  `call: {type: "voice"|"video"}` (el campo sólo aparece en llamadas). Se
  registra una vez, al sonar; no dice si se atendió. Cuenta como no leído y
  sale por el webhook. El servicio no la rechaza: el teléfono sigue sonando.
  Las llamadas de grupo no se registran.

### El ciclo de un agente

```text
GET  /conversations                          → ¿cuál tiene unread > 0?
GET  /conversations/:id/messages             → lo nuevo desde mi marcador
POST /conversations/:id/receipts {upToSeq}   → tildes azules: "lo vi"
POST /conversations/:id/typing {composing}   → "escribiendo…" mientras pienso
POST /conversations/:id/messages {text}      → responder (202; corta el typing)
POST /conversations/:id/read {seq: next}     → marcar hasta dónde procesé
```

`test/agent-loop.test.js` corre este ciclo de punta a punta sobre
`MemoryTransport`.

### Adaptador MCP para agentes (`packages/mcp`)

Servidor MCP por stdio, sin dependencias, que expone la API como
herramientas: `list_inbox`, `read_new_messages` (con `mark_read`), `reply`,
`send_file` (con `gif_playback` para un mp4 animado; `.ogg` sale como nota de voz), `mark_read` y
`get_transcript`, `send_call_link` y `download_media` (guarda un adjunto recibido en
`WA_MCP_DOWNLOAD_DIR`, o si no en un directorio temporal privado del proceso,
y devuelve la ruta). `send_file` sólo puede leer
archivos dentro de `WA_MCP_FILES_DIR` (resuelve symlinks y rechaza lo que caiga
afuera); sin esa variable, la herramienta está deshabilitada. Salidas compactas y errores accionables
("esperá 30 s"). Es un consumidor más de la API pública.

```json
{ "mcpServers": { "whatsapp": {
    "command": "node",
    "args": ["/ruta/a/whatsapp-service/packages/mcp/index.js"],
    "env": { "WA_SERVICE_URL": "http://127.0.0.1:3001", "WA_SERVICE_API_KEY": "wsk_…" } } } }
```

### Agente de referencia (`examples/claude-agent`)

Un consumidor completo listo para correr: recibe el webhook (firma
verificada), junta ráfagas de mensajes, arma la transcripción, le pide la
respuesta a `claude -p` **sin herramientas** y contesta. Registra su
suscripción al arrancar y la borra al salir.

```bash
WA_SERVICE_URL=http://127.0.0.1:3001 WA_SERVICE_API_KEY=wsk_… \
  AGENT_SYSTEM_PROMPT="Sos el asistente de …" node examples/claude-agent/index.js
```

### Webhook: que el servicio le avise al agente (F4b)

En vez de preguntar cada tanto, el agente registra una URL y el servicio le
**empuja** cada mensaje entrante de las conversaciones que puede leer. Requiere
`INBOUND_CAPTURE=true`.

| Método | Endpoint | Body | Response |
|---|---|---|---|
| POST | `/subscriptions` | JSON `{url}` (http/https) | 201 `{ok, subscription, secret}` — **el secreto se muestra una sola vez** |
| GET | `/subscriptions` | — | `{ok, subscriptions[]}` (las propias, sin secreto) |
| DELETE | `/subscriptions/:id` | — | `{ok}` · 404 (la key `all` borra cualquiera) |

Cada entrega es un `POST` a la URL con:

```text
X-Webhook-Id:        dlv_…   (igual en cada reintento: clave para deduplicar)
X-Webhook-Timestamp: <unix seconds>
X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>

{"event": "message.created" | "message.updated",
 "deliveryId": "dlv_…",
 "conversation": {"id", "channel", "address"},
 "message": {"id", "seq", "direction", "author", "text", "status", "at"}}
```

El agente **verifica la firma** y descarta timestamps viejos (replay). Responde
2xx rápido y procesa aparte. Si falla, el servicio reintenta a 1 s, 5 s y 25 s
(timeout 5 s por intento) y después **abandona**: el mensaje no se pierde,
queda en el almacén y el agente lo recupera con `GET .../messages` desde su
marcador. Webhook para la latencia, cursor para la garantía.

#### Detalles del contrato del webhook

- **Headers exactos** (HTTP no distingue mayúsculas): `x-webhook-id`,
  `x-webhook-timestamp`, `x-webhook-signature`. El timestamp está en
  **segundos** Unix, como string.
- **Firma:** `sha256=` + hex de `HMAC-SHA256(secret, "<timestamp>.<body crudo>")`.
  Verificar sobre los bytes recibidos, no sobre el JSON re-serializado, y
  comparar en tiempo constante.
- **Tolerancia del timestamp:** el servicio **no la impone**; la decide el
  receptor. Recomendado: rechazar a más de 300 s del reloj local.
- **Payload:** `{event, deliveryId, conversation{id, channel, address},
  message{id, seq, direction, author, text, status, at, media}}`. `deliveryId` es igual
  a `x-webhook-id`. `message.direction` es siempre `"in"`.
- **Llamadas:** una llamada entrante llega como `message.created` con
  `message.call: {type}` (ver § Llamadas).
- **Eventos:** `message.created` (nuevo) y `message.updated` (un
  `undecryptable` que se completó: **mismo `message.id` y `seq`**, ahora con
  texto). Deduplicar por `(message.id, status)`, no sólo por `message.id`.
- **Lo recibido durante una caída** (servicio parado o WhatsApp desconectado)
  entra al reconectar, desde v0.11.2: `message.created` por cada uno, con
  `at` = la hora original de WhatsApp. Puede ser una ráfaga; si el agente no
  debe contestar pedidos viejos, que filtre por `at`.
- **Sin señales vacías** (desde v0.11.3): reacciones, ediciones, borrados y
  el encabezado de un álbum no llegan. Cada foto de un álbum llega como un
  mensaje propio, sin campo que las agrupe: agrupar por tiempo. Una
  ubicación o un contacto sí llegan, con `text` y `media` en `null`.
- **Sin eco:** las respuestas del agente no vuelven por el webhook, y los
  mensajes `fromMe` de WhatsApp se descartan. Eso incluye lo que una persona
  escriba **a mano desde el celular** del número: no aparece ni en el webhook
  ni en la transcripción.
- **Adjuntos entrantes:** `message.media` trae
  `{type, name, mimetype, size, available}` (`null` si no hay adjunto); el
  caption llega como `text` (o `null`). `type` es `image`, `video`, `gif`,
  `audio`, `voice` (nota de voz), `document` o `sticker`. Lo mismo ve
  `GET .../messages`. Metadatos desde v0.9.0; lo recibido antes quedó con
  `media: null`.
- **El archivo, sólo de los tipos configurados** (`INBOUND_MEDIA_TYPES`,
  desde v0.10.0). El servicio lo baja apenas llega el mensaje y **recién
  después** manda el webhook: si `available` es `true`, el archivo ya se puede
  pedir con `GET .../messages/:messageId/media`. `false` = tipo no
  configurado, más grande que `INBOUND_MEDIA_MAX_MB`, descarga fallida o ya
  purgado. El servicio no transcribe: eso es del consumidor.

⚠️ El servicio hace POST a la URL que registre cualquier key, incluidas
direcciones internas (el caso principal es un agente en `localhost`). Las keys
las emite el operador; no le des una a alguien en quien no confiás.

⚠️ **Los scopes sólo se hacen cumplir con `API_KEY` seteada.** Con `API_KEY`
vacía un request sin key es `all`, así que una key de agente no protege nada.

```bash
# alta de un agente y acceso a una conversación
KEY=$(curl -s -X POST localhost:3001/principals -H "x-api-key: $API_KEY" \
  -H 'content-type: application/json' -d '{"name":"agente-ventas"}' | jq -r .key)
CONV=$(curl -s -X POST localhost:3001/conversations -H "x-api-key: $API_KEY" \
  -H 'content-type: application/json' -d '{"address":"whatsapp:+5490000000000"}' | jq -r .conversation.id)
PRN=$(curl -s localhost:3001/principals -H "x-api-key: $API_KEY" | jq -r '.principals[-1].id')
curl -s -X POST localhost:3001/conversations/$CONV/grants -H "x-api-key: $API_KEY" \
  -H 'content-type: application/json' -d "{\"principal_id\":\"$PRN\"}"
```

### Ejemplos

```bash
# Texto (requiere JID completo)
curl -X POST http://localhost:3001/send-text \
  -H "Content-Type: application/json" \
  -d '{"to":"5490000000000@s.whatsapp.net","text":"Hola"}'

# Imagen
curl -X POST http://localhost:3001/send-image \
  -F "to=5490000000000" \
  -F "caption=Texto opcional" \
  -F "image=@/ruta/al/archivo.png"

# Archivo
curl -X POST http://localhost:3001/send-file-dm \
  -F "to=5490000000000" \
  -F "caption=Texto opcional" \
  -F "file=@/ruta/al/archivo.xlsx"

# A grupo
curl -X POST http://localhost:3001/send-image \
  -F "to=120363000000000000@g.us" \
  -F "image=@captura.png"
```

### Resolución de targets (`transport/baileys.js:resolveLegacyTarget`)

Desde F1 los envíos no llaman a `sock.sendMessage` desde `api.js`: pasan por el
`ChatTransport`. La resolución de targets de los endpoints viejos vive en el
adaptador de WhatsApp, con las mismas reglas de siempre:

- Si `to` contiene `@`: se usa tal cual (asume JID válido)
- Si es solo numérico: se mappea a `<num>@s.whatsapp.net`
- Para grupo: pasar `<id>-<timestamp>@g.us` tal cual

### Formato de JIDs

```
Individual:  5490000000000@s.whatsapp.net
Grupo:       5490000000001-1576247284@g.us
LID interno: 100000000000000@lid     ← internal addressing (no usar para enviar)
```

⚠️ **NUNCA mandes a `@lid` desde la API** — eso es addressing interno que Baileys maneja solo. Para targets siempre PN (número) o ID de grupo.

---

## Cola: comportamiento

- **Persistente en SQLite** (`lib/job-store.js`, `node:sqlite` built-in — cero dependencias). Restart del service **no** pierde jobs.
- Procesa **secuencial** (1 job a la vez). Espera `delay_ms` random en `[MIN, MAX]` entre jobs.
- **Warmup**: tras `connection: open`, espera `WHATSAPP_WARMUP_MS` antes del primer send.
- Re-check de `sessionReady` antes del send **NO** está implementado (race condition pendiente — ver § Pendientes).

`/queue/status` devuelve los últimos 50 jobs terminados en `recent[]`. Cada uno: `{id, type, target, status, error, finishedAt}`. Status posibles: `pending`, `processing`, `sent`, `error`.

### Por qué los jobs son datos y no closures

Un job guarda `{type, target, payload, media}` — nunca una función. El `type`
("text", "image", "file", "file-dm") mapea a un handler que `lib/api.js`
registra al montar las rutas. **Eso es lo que permite que un job aceptado antes
de un restart se entregue después**: el proceso nuevo lee la fila y despacha por
tipo.

Consecuencia práctica: si agregás un endpoint que encola, tenés que registrar su
handler con `messageQueue.registerHandler(type, fn)` **antes** de
`messageQueue.start()`. Un job cuyo tipo no tiene handler falla con
`status: "error"` en vez de trabar la cola.

Los bytes de imágenes y archivos van en una columna BLOB y se borran cuando el
job termina, así la base no crece sin techo. Los jobs terminados se purgan al
arrancar según `QUEUE_RETENTION_DAYS`.

### Recuperación tras una caída

Un job que quedó en `processing` cuando el proceso murió vuelve a `pending` en
el próximo arranque (`recoverInterrupted()`). **Puede reenviarse un mensaje que
ya había salido** si el crash ocurrió justo entre el `sendMessage` y el marcado
en base. Es la decisión deliberada: preferimos un duplicado ocasional a un
informe que nunca llega. La deduplicación es del consumidor — el servicio no la
hace, igual que no hace allowlist.

### Cuándo cambiar delays

| Escenario | min/max delay | warmup |
|---|---|---|
| Test individual (1-3 jobs a 1 número) | 0 / 0 | 0 |
| Operación normal (5-20 jobs a varios) | 10000 / 30000 | 30000 |
| Daily masivo (30-100+ jobs) | 90000 / 180000 | 120000 |
| Cuenta etiquetada como spam | 180000 / 360000 | 180000 |

⚠️ Con delays bajos en envíos masivos, WhatsApp puede flaggear la cuenta como bot. Para producción **siempre 90s+**.

---

## Deploy con Docker

```bash
docker build -t whatsapp-service .

docker run -d --name whatsapp-service \
  -p 3001:3001 \
  -e API_KEY="$API_KEY" \
  -v whatsapp-session:/app/session \
  -v whatsapp-data:/app/data \
  whatsapp-service
```

⚠️ **`session/` y `data/` tienen que ser volúmenes.** Sin volumen, cada
`docker run` arranca sin sesión (QR de nuevo) y sin cola (jobs perdidos).

El primer pareo necesita el QR, que sale por los logs:

```bash
docker run --rm -it -e PRINT_QR=true -v whatsapp-session:/app/session whatsapp-service
```

⚠️ **Nunca dos procesos Baileys contra el mismo `session/`.** Corrompe la sesión
y obliga a re-parear. Las carpetas `session.dead-*` del disco son justamente eso
ya ocurrido. Si levantás el contenedor, parás el service de systemd primero.

El `HEALTHCHECK` de la imagen pega a `/health`, que devuelve 200 mientras el
proceso viva. Un WhatsApp desconectado se reporta en el body, **no** como probe
fallida: si no, el orquestador reiniciaría en loop un servicio que sólo está
esperando que lo pareen.

---

## Troubleshooting

### "Esperando este mensaje" en receptor

```bash
journalctl --user -u whatsapp-service.service --since "5 min ago" \
  | grep -iE "prekey|MAC|decrypt|fail|level\":50"
```

Si ves `PreKeyError` / `Bad MAC` / errores Signal masivos:

1. **Si afecta a UN receptor solo**: probablemente reinstaló WhatsApp o cambió de cel. Borrar `session/session-{jid_receptor}.json` y reiniciar el service. La sesión Signal se re-establece sola al próximo send.
2. **Si afecta a TODOS los receptores**: regresión LID. Verificar:
   - `package.json` tiene baileys >= 7.0.0-rc13
   - `lib/baileys.js` wraps `state.keys` con `makeCacheableSignalKeyStore`
   - Re-pair vía QR (sesión corrupta global)

### Cola atascada

```bash
journalctl --user -u whatsapp-service.service --since "1 min ago" | tail -20
```

Patrones a buscar:
- `"Esperando warm-up WhatsApp antes de enviar"` → normal, esperar
- `connection.close` → reconectando, esperar 5-10s
- `Stream errored: Error 515` → desconectado por WhatsApp (otro dispositivo se vinculó, revisar device manager en cel)
- Sin actividad → service colgado, hacer `systemctl --user restart whatsapp-service.service`

### Re-pair completo (sesión inutilizable)

```bash
systemctl --user stop whatsapp-service.service
mv ~/projects/work/whatsapp-service/session ~/projects/work/whatsapp-service/session.dead-$(date +%s)
mkdir ~/projects/work/whatsapp-service/session

# habilitar QR en logs
cat > ~/.config/systemd/user/whatsapp-service.service.d/qr.conf <<'EOF'
[Service]
Environment=PRINT_QR=true
EOF
systemctl --user daemon-reload && systemctl --user start whatsapp-service.service

# esperar ~15 seg, ver QR
sleep 15
journalctl --user -u whatsapp-service.service --since "30 sec ago" | grep -A 35 "Escanea el QR"
```

Escanear desde el cel: **Configuración → Dispositivos vinculados → Vincular dispositivo**.

### Logs verbose / silencioso

```bash
# debug (mucho output)
echo 'Environment=BAILEYS_LOG_LEVEL=debug' > ~/.config/systemd/user/whatsapp-service.service.d/diagnostics.conf
systemctl --user daemon-reload && systemctl --user restart whatsapp-service.service

# warn (producción estable)
echo 'Environment=BAILEYS_LOG_LEVEL=warn' > ~/.config/systemd/user/whatsapp-service.service.d/diagnostics.conf
systemctl --user daemon-reload && systemctl --user restart whatsapp-service.service
```

---

## Comandos operativos rápidos

```bash
# Estado del servicio
systemctl --user is-active whatsapp-service.service

# Logs en vivo
journalctl --user -u whatsapp-service.service -f

# Conexión OK?
curl -s http://localhost:3001/status | jq

# Cola
curl -s http://localhost:3001/queue/status | jq

# Reiniciar
systemctl --user restart whatsapp-service.service
```

---

## Integración con el pipeline de reportes

El consumidor principal es un pipeline de reportes en Python, que pega a este
service por HTTP. La URL se configura del lado del consumidor:

```
WHATSAPP_SERVICE_URL=http://localhost:3001
```

Corre por timer de systemd. Cada reporte define sus destinatarios, el pipeline
resuelve el contacto y encola un job por envío.

⚠️ Ese pipeline **no manda la API key todavía**. Activar `API_KEY` acá sin
actualizarlo en la misma pasada le rompe la entrega.

---

## Rollback completo a v6.7.16

Si v7 introduce bugs no detectados en producción:

```bash
systemctl --user stop whatsapp-service.service
cd ~/projects/work/whatsapp-service
git checkout pre-baileys-v7-20260605-174520
npm install
rm -rf session && cp -r session.bak-20260605-174520 session
systemctl --user start whatsapp-service.service
```

Con esto volvés al estado pre-upgrade en ~1 minuto. El problema "Esperando este mensaje" reaparece, pero el service funciona en lo demás.

---

## Pendientes / Gotchas conocidos

1. **Race condition al enviar tras reconnect** (Finding #2 del análisis original) — `lib/message-queue.js` no re-checkea `sessionReady` antes de `sock.sendMessage`. Si la conexión se cae durante el sleep del queue y se reconecta justo antes del send, podría mandar a un socket roto.

   **Fix sugerido**: en el `run()` callback del queue, llamar `baileysMgr.getStatus()` y abortar (re-queue) si no está conectado.

2. **`addressingMode` per-message no especificado** — v7 expone `WAMessageAddressingMode = { PN, LID }` pero la implementación actual no lo setea en `sendMessage`. Baileys auto-resuelve via signal repository, OK para 99% de casos. Si aparecen problemas con contactos nuevos: investigar pasar `{addressingMode: WAMessageAddressingMode.LID}` en `sendMessage`.

3. ~~**Branch `feat/baileys-v7-lid` sin PR**~~ **Mergeado a `main`** el 2026-08-27,
   fast-forward. No hubo PR porque el repo no tiene remote. La branch quedó
   apuntando al mismo commit que `main`; se puede borrar.

3b. ~~**Credenciales de sesión en el historial de git.**~~ **Resuelto el
   2026-08-27** con `git filter-repo --path-glob 'session*' --invert-paths`.
   El historial ya no contiene ningún archivo de sesión; los 9 commits, la
   branch `main` y el tag de rollback sobrevivieron. Todos los hashes
   cambiaron. Backup del `.git` previo en
   `../whatsapp-service.gitbak-20260827-013101/`. Ver § Antes de crear el
   remote.

4. **`PRINT_QR=true` drop-in activo** — remover después de validar 24h de operación estable.

5. **`BAILEYS_LOG_LEVEL=debug` activo** — bajar a `warn` después de validar estabilidad post-upgrade.

6. **`.env.example` desactualizado** — no lista `API_KEY`, `HOST`, `DATA_DIR`,
   `QUEUE_DB_PATH` ni `QUEUE_RETENTION_DAYS`. La tabla de § Config es la fuente
   de verdad mientras tanto.

7. **MCP sin empezar** — `packages/mcp` (stdio + streamable HTTP) es el paso 5
   de `docs/plan-standalone-api-mcp.md`. Requiere `@modelcontextprotocol/sdk`,
   o sea `npm install`, o sea levantar el congelamiento por Shai-Hulud.

8. **Parche propio sobre Baileys rc13: `lib/offline-drain.js`** (v0.11.1).
   rc13 no confirma los `<status>` y pide una sola tanda de 100 pendientes;
   tras un corte largo el servidor retenía todos los mensajes entrantes
   (conectado, pero sin recibir nada) y cortaba cada ~50 min con un
   `stream errored out` cuyo `reasonNode` es `<ack class="status">`. El módulo
   confirma los `<status>` y sigue pidiendo tandas hasta `<ib><offline>`.
   **Al actualizar Baileys**, verificar si ya trae un handler `CB:status` y
   pide más de un `offline_batch` (Baileys#2954, PRs #2866/#2926); si es así,
   sacar el módulo.

---

## Antes de crear el remote

✅ **El historial ya está limpio.** El 2026-08-27 se corrió:

```bash
git filter-repo --path-glob 'session*' --invert-paths --force
```

Qué pasó: los ~8380 archivos de sesión que `a3f3bc4` había commiteado
desaparecieron del historial. `.git` bajó de 2.8 MB a 276 KB. Se conservaron los
9 commits, la branch `main` y el tag `pre-baileys-v7-20260605-174520`, así que el
rollback a v6.7.16 sigue funcionando. **Todos los hashes cambiaron** — los que
aparezcan en documentos viejos ya no existen.

Se eligió reescribir en vez de `rm -rf .git && git init` justamente por el tag:
es el camino de rollback documentado en § Rollback completo a v6.7.16, y un
historial nuevo lo habría borrado.

Backup del `.git` anterior en `../whatsapp-service.gitbak-20260827-013101/`
(todavía **contiene las credenciales** — borralo cuando estés tranquilo, y no lo
copies a ningún lado).

Verificación, para repetir después de cualquier cambio de historial:

```bash
git log --all --name-only --pretty=format: | grep -c '^session'   # tiene que dar 0
```

Con eso ya se puede crear el remote (**privado**) y pushear.

---

## Referencias

- Engram `id=1594` — fix completo del bug "Esperando este mensaje" (Baileys v6→v7 + LID + cacheable key store)
- Engram `id=1545` — mitigaciones originales (queue delays + warmup) que mitigaban pero no resolvían
- Engram `id=1559` — session summary del 2026-06-05 con detalle de la migración
- Issues upstream confirmando el patrón LID: [#1924](https://github.com/WhiskeySockets/Baileys/issues/1924), [#1964](https://github.com/WhiskeySockets/Baileys/issues/1964), [#2297](https://github.com/WhiskeySockets/Baileys/issues/2297)
- [Baileys v7 migration guide](https://baileys.wiki/docs/migration/to-v7.0.0/)
- [DeepWiki — message reception and decryption](https://deepwiki.com/WhiskeySockets/Baileys/5.3-message-reception-and-decryption)
