/**
 * Offline drain — two gaps in Baileys 7.0.0-rc13 that stall delivery.
 *
 * 1. Baileys registers no handler for top-level <status> stanzas (contacts'
 *    status updates), so it never acks them. The server re-sends them on every
 *    connection and, every ~50 min, closes the stream over the missing ack.
 * 2. On connect, Baileys requests a single <offline_batch count="100"/>. With
 *    more than 100 pending items the server waits for the next request that
 *    never comes, and holds everything behind them, live messages included.
 *
 * This keeps asking for batches (one per `batchSize` offline stanzas, or after
 * `idleMs` of silence) until the server signals <ib><offline>, and acks every
 * <status>. Upstream: WhiskeySockets/Baileys#2954, PRs #2866 and #2926. Drop
 * this once a released Baileys version does both.
 */
"use strict";

const MAX_REQUESTS = 200;

/**
 * @param {object} sock — a Baileys socket (ws, sendNode, sendMessageAck)
 * @param {object} options
 * @param {object} options.logger
 * @param {number} [options.batchSize=100]
 * @param {number} [options.idleMs=10000]
 * @returns {{ stop: function }}
 */
function installOfflineDrain(sock, { logger, batchSize = 100, idleMs = 10_000 }) {
  let draining = false;
  let sinceRequest = 0;
  let requests = 0;
  let timer = null;

  function clearTimer() {
    clearTimeout(timer);
    timer = null;
  }

  function armTimer() {
    clearTimer();
    timer = setTimeout(requestBatch, idleMs);
    timer.unref?.();
  }

  function requestBatch() {
    timer = null;
    if (!draining) return;
    if (requests >= MAX_REQUESTS) {
      logger.warn({ requests }, "Offline drain: tope de pedidos alcanzado");
      draining = false;
      return;
    }
    requests++;
    sinceRequest = 0;
    logger.debug({ requests }, "Offline drain: pidiendo otra tanda");
    sock
      .sendNode({
        tag: "ib",
        attrs: {},
        content: [{ tag: "offline_batch", attrs: { count: String(batchSize) } }],
      })
      .catch((err) => logger.warn({ err: err.message }, "Offline drain: no se pudo pedir la tanda"));
    armTimer();
  }

  function onStatus(node) {
    sock
      .sendMessageAck(node)
      .catch((err) => logger.warn({ err: err.message }, "No se pudo confirmar un status"));
  }

  function onPreview() {
    // Baileys itself sends the first batch request on the preview.
    draining = true;
    sinceRequest = 0;
    requests = 0;
    armTimer();
  }

  function onFrame(frame) {
    if (!draining || frame instanceof Uint8Array || frame?.attrs?.offline === undefined) return;
    sinceRequest++;
    if (sinceRequest >= batchSize) requestBatch();
    else armTimer();
  }

  function onOffline() {
    if (draining) logger.info({ requests }, "Offline drain: cola pendiente vaciada");
    draining = false;
    clearTimer();
  }

  sock.ws.on("CB:status", onStatus);
  sock.ws.on("CB:ib,,offline_preview", onPreview);
  sock.ws.on("frame", onFrame);
  sock.ws.on("CB:ib,,offline", onOffline);

  function stop() {
    draining = false;
    clearTimer();
    sock.ws.off("CB:status", onStatus);
    sock.ws.off("CB:ib,,offline_preview", onPreview);
    sock.ws.off("frame", onFrame);
    sock.ws.off("CB:ib,,offline", onOffline);
  }

  return { stop };
}

module.exports = { installOfflineDrain };
