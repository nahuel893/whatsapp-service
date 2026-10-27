/**
 * Inbound capture — persists every message the transport receives.
 *
 * The store is the source of truth (design D4): a message is written here
 * before anything tries to deliver it, so a consumer that is down loses
 * nothing.
 *
 * Logs carry ids and the outcome, never the message text.
 */
"use strict";

const MAX_PARALLEL_DOWNLOADS = 2;

/**
 * @param {object} deps
 * @param {import("./transport/contract").ChatTransport} deps.transport
 * @param {{recordInbound: function}} deps.store — a conversation store
 * @param {{info: function, error: function}} deps.logger — pino-style
 * @param {function} [deps.onStored] — called with {conversation, message,
 *   outcome} once a message is stored or completed (not for a duplicate).
 *   The webhook dispatcher hangs here; it must not throw into the capture.
 * @param {boolean} [deps.includeGroups] — capture group messages. Off by
 *   default: a number used by an agent is often also in groups of people who
 *   never addressed the agent, and a group message dropped here is never
 *   stored, listed or pushed to any consumer.
 * @param {{save: function}} [deps.media] — media store. With it, attachments
 *   of `mediaTypes` are downloaded after the message is stored, and the
 *   message is announced (onStored) only once the download settled, so a
 *   consumer told about a voice note can fetch it right away.
 * @param {Set<string>} [deps.mediaTypes] — media.type values to download
 * @param {number} [deps.maxMediaBytes] — larger files are not kept
 * @param {number} [deps.downloadTimeoutMs] — a download taking longer is
 *   aborted and counted as failed
 * @returns {{stop: function, settled: function}} — settled() resolves once
 *   every download in flight finished
 */
function createInboundCapture({
  transport,
  store,
  logger,
  onStored = null,
  includeGroups = false,
  media = null,
  mediaTypes = new Set(),
  maxMediaBytes = 16 * 1024 * 1024,
  downloadTimeoutMs = 60_000,
}) {
  const inFlight = new Set();

  /**
   * Runs a download with a deadline. Past it the download is told to stop
   * (signal) and treated as failed, so a stalled transfer can never hold a
   * slot, or its message's announcement, forever.
   */
  function withTimeout(fn) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`download timed out after ${downloadTimeoutMs} ms`);
        controller.abort(err);
        reject(err);
      }, downloadTimeoutMs);
    });
    return Promise.race([fn(controller.signal), deadline]).finally(() => clearTimeout(timer));
  }

  // At most MAX_PARALLEL downloads at once: a burst of attachments must not
  // hold dozens of files in memory together.
  let active = 0;
  const waiting = [];
  async function withSlot(fn) {
    if (active >= MAX_PARALLEL_DOWNLOADS) await new Promise((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  function announce(event) {
    if (!onStored) return;
    try {
      onStored(event);
    } catch (err) {
      logger.error({ err, messageId: event.message.id }, "Falló la notificación de un mensaje entrante");
    }
  }

  function wantsDownload(msg) {
    if (!media || typeof msg.download !== "function" || !msg.media) return false;
    if (!mediaTypes.has(msg.media.type)) return false;
    if (msg.media.size != null && msg.media.size > maxMediaBytes) {
      logger.info({ externalId: msg.externalId, size: msg.media.size }, "Adjunto entrante demasiado grande: no se descarga");
      return false;
    }
    return true;
  }

  /** Downloads, stores and links the attachment; never rejects. */
  async function download(msg, event) {
    try {
      const bytes = await withSlot(() => withTimeout((signal) => msg.download({ maxBytes: maxMediaBytes, signal })));
      if (bytes.length > maxMediaBytes) {
        logger.info({ messageId: event.message.id, size: bytes.length }, "Adjunto entrante demasiado grande: no se guarda");
        return event;
      }
      store.attachMedia(event.message.id, media.save(bytes));
      return { ...event, message: store.getMessage(event.message.id) };
    } catch (err) {
      logger.error({ err, messageId: event.message.id }, "No se pudo descargar un adjunto entrante");
      return event;
    }
  }

  const unsubscribe = transport.onMessage((msg) => {
    if (msg?.kind === "group" && !includeGroups) {
      logger.info({ externalId: msg.externalId, reason: "group" }, "Mensaje entrante descartado");
      return;
    }
    try {
      const { conversation, message, outcome } = store.recordInbound(msg);
      logger.info(
        {
          conversationId: conversation.id,
          messageId: message.id,
          seq: message.seq,
          status: message.status,
          outcome,
        },
        "Mensaje entrante registrado"
      );
      if (outcome === "duplicate") return;
      const event = { conversation, message, outcome };
      if (!wantsDownload(msg)) {
        announce(event);
        return;
      }
      const pending = download(msg, event).then(announce);
      inFlight.add(pending);
      pending.finally(() => inFlight.delete(pending));
    } catch (err) {
      // Never throw into the transport: a storage failure must not take the
      // connection down. The provider id is logged so the gap is traceable.
      logger.error(
        { err, externalId: msg?.externalId, address: msg?.address },
        "No se pudo registrar un mensaje entrante"
      );
    }
  });

  return {
    stop: unsubscribe,
    async settled() {
      while (inFlight.size) await Promise.all([...inFlight]);
    },
  };
}

module.exports = { createInboundCapture };
