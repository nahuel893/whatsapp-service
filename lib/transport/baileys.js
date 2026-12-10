/**
 * BaileysTransport — the WhatsApp adapter of the ChatTransport port.
 *
 * Wraps the connection manager from lib/baileys.js. It is the only place that
 * knows what a JID is: everything it emits or accepts through the port is a
 * "whatsapp:" URI or a domain-shaped object.
 *
 * Address URIs:
 *   whatsapp:+<digits>     a contact, by phone number
 *   whatsapp:group:<id>    a group
 *   whatsapp:lid:<id>      a contact WhatsApp only identified by LID
 *
 * An inbound message addressed by LID is reported by phone whenever WhatsApp
 * supplies the alternative (remoteJidAlt / participantAlt): the phone is what
 * a consumer already knows, and it is stable across LID migrations.
 */
"use strict";

const crypto = require("node:crypto");

const PN_SUFFIX = "@s.whatsapp.net";
const GROUP_SUFFIX = "@g.us";
const LID_SUFFIX = "@lid";

const GROUP_CACHE_MS = 60_000;

/** Provider keys remembered for read receipts (bounded; oldest evicted). */
const REMEMBERED_KEYS = 5_000;
const TYPING_STATES = new Set(["composing", "paused"]);

/** Baileys wants a pino-style logger for downloads; its chatter is not ours. */
const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

// proto.WebMessageInfo.StubType.CIPHERTEXT: Baileys could not decrypt the
// message. It asks the sender to retry, and the decrypted message arrives
// later with the same key id.
const STUB_CIPHERTEXT = 2;

/** "5490000000000:12@s.whatsapp.net" → "5490000000000" */
function userPart(jid) {
  return jid.slice(0, jid.indexOf("@")).split(":")[0];
}

function jidToUri(jid) {
  if (typeof jid === "string") {
    if (jid.endsWith(PN_SUFFIX)) return `whatsapp:+${userPart(jid)}`;
    if (jid.endsWith(GROUP_SUFFIX)) return `whatsapp:group:${userPart(jid)}`;
    if (jid.endsWith(LID_SUFFIX)) return `whatsapp:lid:${userPart(jid)}`;
  }
  throw new TypeError(`JID with no whatsapp: address form: ${jid}`);
}

function parseAddress(uri) {
  if (typeof uri === "string") {
    let match = /^whatsapp:\+(\d+)$/.exec(uri);
    if (match) return { jid: `${match[1]}${PN_SUFFIX}` };
    match = /^whatsapp:group:([0-9-]+)$/.exec(uri);
    if (match) return { jid: `${match[1]}${GROUP_SUFFIX}` };
    match = /^whatsapp:lid:(\d+)$/.exec(uri);
    if (match) return { jid: `${match[1]}${LID_SUFFIX}` };
  }
  throw new TypeError(`not a whatsapp address: ${uri}`);
}

function formatAddress(addr) {
  return jidToUri(addr.jid);
}

/** Domain OutboundContent → the content object Baileys' sendMessage takes. */
function toProviderContent(content) {
  if (content && typeof content.text === "string") {
    return { text: content.text };
  }
  if (content && content.image) {
    return {
      image: content.image.data,
      caption: content.caption || "",
      mimetype: content.image.mimetype,
    };
  }
  if (content && content.video) {
    return {
      video: content.video.data,
      caption: content.caption || "",
      mimetype: content.video.mimetype,
      ...(content.gifPlayback ? { gifPlayback: true } : {}),
    };
  }
  if (content && content.audio) {
    return {
      audio: content.audio.data,
      mimetype: content.audio.mimetype,
      ...(content.ptt ? { ptt: true } : {}),
    };
  }
  if (content && content.document) {
    return {
      document: content.document.data,
      fileName: content.document.fileName,
      caption: content.caption || "",
      mimetype: content.document.mimetype,
    };
  }
  throw new TypeError("unsupported outbound content");
}

/**
 * Containers WhatsApp puts around the real content: a document with a
 * caption, a view-once photo, any message in a disappearing chat.
 */
const WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
];

function unwrap(message) {
  let current = message;
  for (let depth = 0; current && depth < 5; depth++) {
    const wrapper = WRAPPERS.find((name) => current[name]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current;
}

/**
 * Message fields that only signal something about other messages (a
 * reaction, an edit or delete, an album header, group key exchange) and
 * carry nothing for a consumer to read.
 */
const SIGNALLING_FIELDS = new Set([
  "messageContextInfo",
  "senderKeyDistributionMessage",
  "reactionMessage",
  "encReactionMessage",
  "protocolMessage",
  "albumMessage",
  "pollUpdateMessage",
  "keepInChatMessage",
  "pinInChatMessage",
]);

/** True when every field of the message is signalling-only. */
function isSignallingOnly(message) {
  const fields = Object.keys(message).filter((field) => message[field] != null);
  return fields.length > 0 && fields.every((field) => SIGNALLING_FIELDS.has(field));
}

function textOf(message) {
  return (
    message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.documentMessage?.caption ??
    null
  );
}

function sizeOf(fileLength) {
  if (fileLength == null) return null;
  const n = typeof fileLength.toNumber === "function" ? fileLength.toNumber() : Number(fileLength);
  return Number.isFinite(n) ? n : null;
}

/** Metadata of the attachment, or null. The bytes are never downloaded. */
function mediaOf(message) {
  const kinds = [
    ["imageMessage", () => "image"],
    ["videoMessage", (m) => (m.gifPlayback ? "gif" : "video")],
    ["audioMessage", (m) => (m.ptt ? "voice" : "audio")],
    ["documentMessage", () => "document"],
    ["stickerMessage", () => "sticker"],
  ];
  for (const [field, typeOf] of kinds) {
    const m = message[field];
    if (!m) continue;
    return {
      type: typeOf(m),
      name: m.fileName || null,
      mimetype: m.mimetype || null,
      size: sizeOf(m.fileLength),
    };
  }
  return null;
}

function isoFrom(timestamp) {
  if (timestamp == null) return new Date().toISOString();
  const seconds = typeof timestamp.toNumber === "function" ? timestamp.toNumber() : Number(timestamp);
  return new Date(seconds * 1000).toISOString();
}

/**
 * Maps one Baileys WAMessage to an InboundMessage, or null when it is not a
 * message a consumer should see (own echo, status broadcast, no content).
 */
function toInbound(waMessage) {
  const key = waMessage?.key;
  const undecryptable = waMessage?.messageStubType === STUB_CIPHERTEXT;
  if (!key || key.fromMe || (!waMessage.message && !undecryptable)) return null;
  if (!key.remoteJid || key.remoteJid === "status@broadcast") return null;

  const isGroup = key.remoteJid.endsWith(GROUP_SUFFIX);
  const chatJid = isGroup ? key.remoteJid : key.remoteJidAlt ?? key.remoteJid;
  const authorJid = isGroup ? key.participantAlt ?? key.participant ?? chatJid : chatJid;

  const content = undecryptable ? null : unwrap(waMessage.message);
  // Without this, a reaction or an album header reached the consumer as an
  // empty message (text and media null). Kinds the port cannot read yet
  // (a location, a contact card) still arrive: the contact did write.
  if (content && isSignallingOnly(content)) return null;

  try {
    return {
      externalId: key.id,
      address: jidToUri(chatJid),
      author: jidToUri(authorJid),
      text: content ? textOf(content) : null,
      media: content ? mediaOf(content) : null,
      status: undecryptable ? "undecryptable" : "received",
      kind: isGroup ? "group" : "direct",
      at: isoFrom(waMessage.messageTimestamp),
    };
  } catch {
    // An addressing form the port has no URI for (e.g. a newsletter).
    return null;
  }
}

/**
 * Reads a stream into a Buffer, failing (and destroying the stream) as soon
 * as it goes past maxBytes, or when `signal` aborts.
 */
async function readCapped(stream, maxBytes, signal) {
  // An abort destroys the stream, which ends the loop below with its reason.
  const onAbort = () => stream.destroy(signal.reason ?? new Error("download aborted"));
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        throw new Error(`the file is larger than ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * An incoming call as an InboundMessage, or null. Only the offer is reported
 * (once per call; ringing, timeout and the rest are the same call). Group
 * calls are left out, like group messages are by default.
 */
function callToInbound(call) {
  if (!call || call.status !== "offer" || call.isGroup || !call.id) return null;
  const jid = call.callerPn || call.from;
  if (!jid) return null;
  try {
    const address = jidToUri(jid);
    return {
      externalId: `call-${call.id}`,
      address,
      author: address,
      text: null,
      media: null,
      call: { type: call.isVideo ? "video" : "voice" },
      status: "received",
      kind: "direct",
      at: call.date instanceof Date && !Number.isNaN(call.date.getTime()) ? call.date.toISOString() : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * @param {object} manager — the connection manager from createManager()
 * @param {object} [options]
 * @param {{warn: function}} [options.logger]
 * @param {(waMessage: object) => Promise<Buffer>} [options.downloadMedia] —
 *   fetches an attachment's bytes; Baileys' downloadMediaMessage by default
 * @returns {import("./contract").ChatTransport & {resolveLegacyTarget: function}}
 */
function createBaileysTransport(manager, { logger = console, downloadMedia = null } = {}) {
  // Baileys is required lazily: the adapter's tests never load it.
  const fetchMedia =
    downloadMedia ||
    (async (waMessage, { maxBytes = Infinity, signal } = {}) => {
      const { downloadMediaMessage } = require("@whiskeysockets/baileys");
      const sock = manager.getSock();
      const stream = await downloadMediaMessage(
        waMessage,
        "stream",
        {},
        // An old message's CDN link expires; reuploadRequest asks the sender's
        // phone to upload it again.
        { logger: silentLogger, reuploadRequest: (m) => sock.updateMediaMessage(m) }
      );
      // Streamed: the declared size is the sender's word, so the cap is
      // enforced on the bytes as they arrive, not after buffering them all.
      return readCapped(stream, maxBytes, signal);
    });

  const handlers = new Set();
  // A read receipt must carry the key exactly as WhatsApp delivered it (an
  // @lid remoteJid, a group participant), not the phone address we expose.
  const keysById = new Map();
  let unsubscribeProvider = null;

  function remember(key) {
    keysById.delete(key.id);
    keysById.set(key.id, {
      remoteJid: key.remoteJid,
      id: key.id,
      fromMe: false,
      ...(key.participant ? { participant: key.participant } : {}),
    });
    if (keysById.size > REMEMBERED_KEYS) keysById.delete(keysById.keys().next().value);
  }
  let groupCache = { at: 0, byName: new Map() };

  function deliver(msg) {
    for (const handler of handlers) {
      const fail = (err) => logger.warn(`inbound handler failed: ${err?.message ?? err}`);
      try {
        // An async handler's rejection would otherwise be unhandled, which
        // Node's default policy turns into a process crash.
        Promise.resolve(handler(msg)).catch(fail);
      } catch (err) {
        fail(err);
      }
    }
  }

  function dispatch(event) {
    if (event?.type === "call") {
      for (const call of event.data || []) {
        const msg = callToInbound(call);
        if (msg) deliver(msg);
      }
      return;
    }
    // "append" is how Baileys emits messages that arrived while this client
    // was offline (stanzas with the offline attribute). Ignoring it silently
    // dropped everything received during an outage. History sync does not
    // come through here (messaging-history.set), and duplicates are
    // idempotent in the store (same externalId).
    if (event?.type !== "messages.upsert") return;
    if (event.data?.type !== "notify" && event.data?.type !== "append") return;
    for (const waMessage of event.data.messages || []) {
      const msg = toInbound(waMessage);
      if (!msg) continue;
      if (msg.media) msg.download = (options) => fetchMedia(waMessage, options);
      remember(waMessage.key);
      deliver(msg);
    }
  }

  // The group list is a network call to WhatsApp. Fetching it once per
  // message saturates it during a batch (the daily sends dozens of images in
  // seconds), so it is cached briefly.
  async function groupsByName(sock) {
    if (Date.now() - groupCache.at < GROUP_CACHE_MS && groupCache.byName.size) {
      return groupCache.byName;
    }
    const groups = await sock.groupFetchAllParticipating();
    const byName = new Map();
    for (const g of Object.values(groups)) {
      byName.set(String(g.subject).toLowerCase(), g.id);
    }
    groupCache = { at: Date.now(), byName };
    return byName;
  }

  return {
    async connect() {
      await manager.connect();
    },

    async disconnect() {
      if (typeof manager.disconnect === "function") await manager.disconnect();
    },

    status() {
      const { connected, phone } = manager.getStatus();
      return { connected: Boolean(connected), identity: phone ? `whatsapp:+${phone}` : null };
    },

    capabilities() {
      return { media: true, replyTo: true, groups: true, readReceipts: true, typing: true };
    },

    parseAddress,
    formatAddress,

    async send(addr, content) {
      const providerContent = toProviderContent(content);
      const result = await manager.getSock().sendMessage(addr.jid, providerContent);
      // Baileys may resolve without the sent message; the id is then ours.
      return { externalId: result?.key?.id || `local-${crypto.randomUUID()}` };
    },

    /**
     * A link anyone can open to join a WhatsApp call. WhatsApp Web cannot
     * place or take a call itself, so this is how a call gets started.
     */
    async createCallLink(type) {
      const token = await manager.getSock().createCallLink(type === "video" ? "video" : "audio");
      if (!token) throw new Error("WhatsApp did not return a call link");
      return `https://call.whatsapp.com/${type === "video" ? "video" : "voice"}/${token}`;
    },

    async setTyping(addr, state) {
      if (!TYPING_STATES.has(state)) throw new TypeError(`unsupported typing state: ${state}`);
      await manager.getSock().sendPresenceUpdate(state, addr.jid);
    },

    /** Blue ticks. Ids never seen by this process fall back to the address. */
    async markRead(addr, externalIds) {
      const keys = externalIds.map(
        (id) => keysById.get(id) || { remoteJid: addr.jid, id, fromMe: false }
      );
      if (keys.length) await manager.getSock().readMessages(keys);
    },

    onMessage(handler) {
      handlers.add(handler);
      if (!unsubscribeProvider) {
        unsubscribeProvider = manager.onEvent(dispatch) || (() => {});
      }
      return () => {
        handlers.delete(handler);
      };
    },

    /**
     * Resolves a target as the pre-port endpoints accept it: a JID, a phone
     * number, or a group name. WhatsApp-specific and NOT part of the port —
     * the conversation endpoints address by URI instead.
     *
     * Never invents a JID. An earlier version, when it could not find the
     * group, stripped the letters from the name and built a phone number out
     * of what was left: the job was marked "sent" towards nobody.
     *
     * @returns {Promise<{jid: string}>}
     */
    async resolveLegacyTarget(target) {
      const raw = String(target);
      if (raw.includes("@")) return { jid: raw };

      const digits = raw.replace(/[^0-9]/g, "");
      if (digits && !/[a-zA-Z]/.test(raw)) return { jid: `${digits}${PN_SUFFIX}` };

      let byName;
      try {
        byName = await groupsByName(manager.getSock());
      } catch (err) {
        throw new Error(`No se pudo leer la lista de grupos para resolver "${raw}": ${err.message}`);
      }
      const jid = byName.get(raw.toLowerCase());
      if (!jid) {
        throw new Error(
          `No existe un grupo llamado "${raw}" entre los ${byName.size} que este numero integra`
        );
      }
      return { jid };
    },
  };
}

module.exports = { readCapped, createBaileysTransport };
