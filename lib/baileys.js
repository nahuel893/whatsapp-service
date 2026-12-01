/**
 * Baileys — Connection manager for WhatsApp Web.
 *
 * Pure connection logic: init, reconnect, QR display, session persistence.
 * NO agent logic, NO allowlist, NO forwardToAgent.
 */
"use strict";

const pino = require("pino");
const { initAuthState } = require("./session-store");
const { installOfflineDrain } = require("./offline-drain");

const logger = pino({ level: process.env.LOG_LEVEL || "info" });

/**
 * Creates and manages a Baileys WhatsApp socket connection.
 *
 * @param {object} config — { sessionDir, printQR }
 * @returns {{ getSock: function, getStatus: function, onEvent: function }}
 */
function createManager(config) {
  let sock = null;
  let sessionReady = false;
  let connectedAt = null;
  let phoneNumber = null;
  // Set by disconnect(), so a deliberate close is not treated as a drop.
  let stopped = false;
  let reconnectTimer = null;
  const eventHandlers = [];

  /**
   * Initialize or reconnect the WhatsApp socket.
   * Prints QR to terminal on first auth.
   */
  async function connect() {
    stopped = false;
    return openSocket();
  }

  async function openSocket() {
    const {
      default: makeWASocket,
      DisconnectReason,
      fetchLatestBaileysVersion,
      makeCacheableSignalKeyStore,
    } = await import("@whiskeysockets/baileys");

    const { state, saveCreds } = await initAuthState(config.sessionDir, { logger });
    const { version } = await fetchLatestBaileysVersion();

    // Baileys signal logger shared across socket lifecycle. "warn" surfaces
    // PreKeyError / Bad MAC / Counter errors needed to diagnose decrypt
    // failures while staying quiet in steady state. Override via env.
    const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });

    // disconnect() may have been called while the awaits above were pending.
    if (stopped) return;

    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        // makeCacheableSignalKeyStore avoids losing key coherence between
        // assertSessions + sendMessage, fixing "Invalid PreKey ID" floods
        // and stale-session collisions caused by uncached file-store reads.
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      logger: baileysLogger,
      // printQRInTerminal removed: deprecated in v7. QR is rendered manually
      // in the connection.update handler below.
    });

    // A failed save (a full disk) leaves the previous creds.json intact —
    // writes are atomic — so log it and keep the connection alive; the next
    // creds.update retries. Letting it reject would crash the process.
    sock.ev.on("creds.update", () => {
      saveCreds().catch((err) => {
        logger.error({ err }, "No se pudieron guardar las credenciales de WhatsApp");
      });
    });

    // A socket replaced by a reconnect, or closed by disconnect(), may still
    // emit; only the current socket's events may change state.
    const current = sock;

    // Acks <status> stanzas and drains offline batches past the first 100,
    // which rc13 does not do (see lib/offline-drain.js).
    const drain = installOfflineDrain(sock, { logger });

    sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
      if (connection === "close") drain.stop();
      if (current !== sock) return;

      if (qr && config.printQR) {
        logger.info("Escanea el QR con WhatsApp para autenticar.");
        try {
          const { default: qrcodeTerminal } = await import("qrcode-terminal");
          qrcodeTerminal.generate(qr, { small: true });
        } catch {
          console.log("\nQR (escanea con WhatsApp):\n" + qr + "\n");
        }
      }

      if (connection === "close") {
        const shouldReconnect =
          lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
        sessionReady = false;
        connectedAt = null;
        logger.warn(
          { statusCode: lastDisconnect?.error?.output?.statusCode },
          "Conexión cerrada. Reconectando: %s",
          shouldReconnect
        );
        if (shouldReconnect && !stopped) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!stopped) {
              openSocket().catch((err) => logger.error({ err }, "Error reconectando WhatsApp"));
            }
          }, 5000);
        }
      }

      if (connection === "open") {
        sessionReady = true;
        connectedAt = Date.now();
        phoneNumber = sock.user?.id?.split(":")[0] || null;
        logger.info(
          { phone: phoneNumber },
          "WhatsApp conectado"
        );
      }

      // Notify external event handlers (e.g., inbound message listeners)
      for (const handler of eventHandlers) {
        handler({ connection, lastDisconnect, qr });
      }
    });

    // Forward messages.upsert events to registered handlers
    sock.ev.on("messages.upsert", (data) => {
      if (current !== sock) return;
      for (const handler of eventHandlers) {
        handler({ type: "messages.upsert", data });
      }
    });

    // Forward call events (offers, ringing, timeout…) the same way
    sock.ev.on("call", (data) => {
      if (current !== sock) return;
      for (const handler of eventHandlers) {
        handler({ type: "call", data });
      }
    });
  }

  /**
   * Register a callback for connection and message events.
   * Used externally to wire up inbound message handling.
   *
   * @param {function} handler — receives { connection, lastDisconnect, qr },
   *   { type: "messages.upsert", data } or { type: "call", data }
   * @returns {function} unsubscribe
   */
  function onEvent(handler) {
    eventHandlers.push(handler);
    return () => {
      const index = eventHandlers.indexOf(handler);
      if (index !== -1) eventHandlers.splice(index, 1);
    };
  }

  /** Closes the socket without scheduling a reconnect. */
  async function disconnect() {
    stopped = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    sessionReady = false;
    connectedAt = null;
    const closing = sock;
    sock = null;
    closing?.end?.(undefined);
  }

  /** Returns the current sock (may be null if not connected). */
  function getSock() {
    return sock;
  }

  /** Returns current connection status. */
  function getStatus() {
    return { connected: sessionReady, phone: phoneNumber, connectedAt };
  }

  /** Waits until the connection has been open long enough for session sync. */
  async function waitForWarmup(warmupMs) {
    if (!warmupMs || warmupMs <= 0) return;
    if (!sessionReady || !connectedAt) return;
    const elapsed = Date.now() - connectedAt;
    const remaining = warmupMs - elapsed;
    if (remaining > 0) {
      logger.info({ remaining_ms: remaining }, "Esperando warm-up WhatsApp antes de enviar");
      await new Promise((resolve) => setTimeout(resolve, remaining));
    }
  }

  return { connect, disconnect, getSock, getStatus, onEvent, waitForWarmup };
}

module.exports = { createManager };
