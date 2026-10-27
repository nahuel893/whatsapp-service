/**
 * Chat API — conversations, principals and grants (bidirectional chat design).
 *
 * Mounted by createRouter() after authentication, so every handler can rely
 * on `req.principal`. Administration requires scope `all`; the reading and
 * replying endpoints of later phases check grants instead.
 *
 * Responses use `{ok, ...}` throughout. The pre-port endpoints keep their own
 * frozen shapes; nothing here touches them.
 */
"use strict";

const multer = require("multer");

const { requireScope } = require("./auth");
const { SEES_ALL_CONVERSATIONS } = require("./principal-store");

function invalid(res, message) {
  return res.status(400).json({ ok: false, error: "invalid_request", message });
}

function notFound(res) {
  return res.status(404).json({ ok: false, error: "not_found" });
}

/** The conversation as consumers see it: no internal counters. */
function publicConversation(c) {
  return {
    id: c.id,
    channel: c.channel,
    address: c.address,
    createdAt: c.createdAt,
    lastMessageAt: c.lastMessageAt,
    openedBy: c.openedBy ?? null,
  };
}

/** A message as consumers see it. The provider's externalId stays inside. */
function publicMessage(m) {
  return {
    id: m.id,
    seq: m.seq,
    direction: m.direction,
    author: m.author,
    text: m.text,
    status: m.status,
    at: m.at,
    // An inbound attachment says whether its bytes can be fetched
    // (GET .../media); a reply's bytes are never kept, so it does not.
    media: m.media && m.direction === "in" ? { ...m.media, available: Boolean(m.mediaId) } : m.media ?? null,
    // Only on an incoming call, so ordinary messages keep their shape.
    ...(m.call ? { call: m.call } : {}),
  };
}

/** Image types WhatsApp shows inline; any other file goes as a document. */
const INLINE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
/**
 * Video WhatsApp plays inline. An animated GIF is also sent this way: WhatsApp
 * has no native GIF, only an mp4 flagged gifPlayback (loops, muted).
 */
const VIDEO_TYPE = "video/mp4";

/**
 * Audio WhatsApp plays inline. Ogg/opus is a voice note (the waveform bubble);
 * the rest are audio files with a player. Any other audio goes as a document.
 */
const VOICE_TYPES = new Set(["audio/ogg", "audio/opus", "audio/ogg; codecs=opus"]);
const AUDIO_TYPES = new Set(["audio/mpeg", "audio/mp4", "audio/aac", "audio/x-m4a"]);
const VOICE_MIMETYPE = "audio/ogg; codecs=opus";

/** Downloaded types served under their own mimetype; anything else is octet-stream. */
const SAFE_SERVED_TYPES = /^(audio\/[a-z0-9.+-]+|video\/mp4|image\/(jpeg|png|webp)|application\/pdf)$/;

/** "image" | "video" | "gif" | "voice" | "audio" | "document" — how a file goes out. */
function mediaType(mimetype, gifPlayback) {
  if (gifPlayback) return "gif";
  if (mimetype === VIDEO_TYPE) return "video";
  if (VOICE_TYPES.has(mimetype)) return "voice";
  if (AUDIO_TYPES.has(mimetype)) return "audio";
  return INLINE_IMAGE_TYPES.has(mimetype) ? "image" : "document";
}

/** Builds the transport content for a queued reply with a file. */
function mediaContent(media, buffer, caption) {
  const { type, mimetype, name } = media;
  if (type === "image") return { image: { data: buffer, mimetype }, caption };
  if (type === "video" || type === "gif") {
    return { video: { data: buffer, mimetype }, caption, ...(type === "gif" ? { gifPlayback: true } : {}) };
  }
  // WhatsApp shows no caption on audio; the request handler rejects one.
  if (type === "voice") return { audio: { data: buffer, mimetype: VOICE_MIMETYPE }, ptt: true };
  if (type === "audio") return { audio: { data: buffer, mimetype } };
  return { document: { data: buffer, fileName: name, mimetype }, caption };
}
const DEFAULT_MAX_MEDIA_BYTES = 16 * 1024 * 1024;

const MAX_TEXT_LENGTH = 4096;
const RATE_WINDOW_MS = 60_000;

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;

/** Parses a non-negative integer query/body value; undefined stays undefined. */
function parseCount(value) {
  if (value === undefined) return undefined;
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
}

/**
 * @param {import("express").Router} router — already behind the auth middleware
 * @param {object} deps
 * @param {object} deps.conversations — conversation store
 * @param {object} deps.principals — principal store
 * @param {object} deps.transport — ChatTransport; validates addresses, sends replies
 * @param {object} deps.messageQueue — replies go through the conversation lane
 * @param {function} [deps.beforeSend] — awaited before each send (warm-up)
 * @param {number} [deps.maxRepliesPerMinute] — per-conversation reply cap
 * @param {number} [deps.connectTimeoutMs] — how long a reply waits for a
 *   disconnected transport before failing
 * @param {object} [deps.subscriptions] — subscription store; mounts /subscriptions
 * @param {number} [deps.maxMediaBytes] — size cap of a file in a reply
 * @param {boolean} [deps.agentCanOpenConversations] — let scope `agent` open
 *   conversations with someone who never wrote. Off by default
 * @param {number} [deps.agentOpenPerHour] — cap on conversations agents open
 *   per hour, shared by every agent of the instance
 * @param {number} [deps.typingRenewMs] — how often "composing" is re-sent
 *   while active (WhatsApp drops it after ~10–25 s)
 * @param {object} [deps.media] — media store of downloaded inbound attachments
 */
function mountChatApi(router, deps) {
  const { conversations, principals, transport, messageQueue } = deps;
  const beforeSend = deps.beforeSend || (async () => {});
  const maxRepliesPerMinute = deps.maxRepliesPerMinute ?? 20;
  const connectTimeoutMs = deps.connectTimeoutMs ?? 300_000;
  const maxMediaBytes = deps.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
  const uploadOne = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMediaBytes, files: 1 } })
    .single("file");

  /**
   * Waits for the transport to be connected. Replies are accepted while it is
   * down (the queue survives restarts, so there is no reason to refuse), and
   * delivered once it is back. Holding the single worker meanwhile costs
   * nothing: no send could go out anyway.
   */
  async function untilConnected() {
    const deadline = Date.now() + connectTimeoutMs;
    while (!transport.status().connected) {
      if (Date.now() >= deadline) {
        throw new Error(`transporte desconectado por más de ${connectTimeoutMs} ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, connectTimeoutMs)));
    }
  }
  const adminOnly = requireScope("all");
  const agentCanOpenConversations = deps.agentCanOpenConversations ?? false;
  const agentOpenPerHour = deps.agentOpenPerHour ?? 10;
  const typingRenewMs = deps.typingRenewMs ?? 8_000;

  // ── Typing indicator ────────────────────────────────────────────────
  // One keep-alive per conversation. It ends at its TTL, on "paused", or
  // when a message is sent to that conversation. Presence updates are not
  // messages: they never touch the queue or the reply cap.
  const typing = new Map();

  function presence(conversation, state) {
    transport.setTyping(transport.parseAddress(conversation.address), state).catch(() => {});
  }

  function stopTyping(conversationId, { notify } = { notify: false }) {
    const active = typing.get(conversationId);
    if (!active) return;
    clearInterval(active.renew);
    clearTimeout(active.expire);
    typing.delete(conversationId);
    if (notify) presence(active.conversation, "paused");
  }

  function startTyping(conversation, ttlSeconds) {
    stopTyping(conversation.id);
    presence(conversation, "composing");
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const renew = setInterval(() => presence(conversation, "composing"), typingRenewMs);
    const expire = setTimeout(() => stopTyping(conversation.id, { notify: true }), ttlSeconds * 1000);
    // Indicators never keep the process alive on shutdown.
    renew.unref();
    expire.unref();
    typing.set(conversation.id, { conversation, renew, expire });
    return expiresAt;
  }

  // A reply is data in the transcript; the job only points at it. The handler
  // is registered here, before the queue starts, so a reply accepted before a
  // restart is still delivered after it.
  async function deliverReply(job, buildContent) {
    const { messageId, conversationId } = job.payload;
    try {
      await untilConnected();
      await beforeSend();
      const message = conversations.getMessage(messageId);
      const conversation = conversations.getConversation(conversationId);
      // The message itself clears "composing" on WhatsApp; just stop renewing.
      stopTyping(conversationId);
      const { externalId } = await transport.send(
        transport.parseAddress(conversation.address),
        buildContent(message)
      );
      conversations.markOutbound(messageId, { status: "sent", externalId });
    } catch (err) {
      conversations.markOutbound(messageId, { status: "error" });
      throw err;
    }
  }

  messageQueue.registerHandler("chat-text", (job) => deliverReply(job, (m) => ({ text: m.text })));

  // The bytes travel in the job (dropped once it finishes); the transcript
  // keeps only the file's metadata.
  messageQueue.registerHandler("chat-media", (job) =>
    deliverReply(job, (m) => mediaContent(m.media, job.media.buffer, m.text || ""))
  );

  /**
   * Answers 429 and returns true when the conversation already had its
   * replies of the last minute. Stops an agent in a loop from flooding a
   * customer — what gets a number flagged as a bot.
   */
  function rateLimited(res, conversation) {
    const windowStart = new Date(Date.now() - RATE_WINDOW_MS).toISOString();
    const reserved = reservedReplies.get(conversation.id) || 0;
    if (conversations.countOutboundSince(conversation.id, windowStart) + reserved < maxRepliesPerMinute) return false;
    const oldest = Date.parse(conversations.oldestOutboundSince(conversation.id, windowStart));
    const retryAfterSeconds = Math.min(60, Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - Date.now()) / 1000)));
    res.set("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      ok: false,
      error: "rate_limited",
      message: `Máximo ${maxRepliesPerMinute} respuestas por minuto en esta conversación.`,
      retryAfterSeconds,
    });
    return true;
  }

  // Replies that passed the rate limit but are still awaiting the provider
  // (a call link) before being recorded. They count against the limit, or
  // concurrent requests would all pass the same check.
  const reservedReplies = new Map();
  function reserveReply(conversationId) {
    reservedReplies.set(conversationId, (reservedReplies.get(conversationId) || 0) + 1);
    return () => {
      const left = reservedReplies.get(conversationId) - 1;
      if (left > 0) reservedReplies.set(conversationId, left);
      else reservedReplies.delete(conversationId);
    };
  }

  /** Records a reply in the transcript and queues its delivery. */
  function queueReply(conversation, { text, media = null, file = null }) {
    const message = conversations.recordOutbound(conversation.id, {
      text,
      author: transport.status().identity,
      media,
    });
    // The conversation lane is for answering someone who wrote. Writing to a
    // contact who never did is unsolicited, and takes the bulk lane's pacing
    // until they reply.
    const lane = conversations.countInboundAfter(conversation.id, 0) > 0 ? "conversation" : "bulk";
    const job = messageQueue.enqueue({
      type: media ? "chat-media" : "chat-text",
      target: conversation.address,
      payload: { messageId: message.id, conversationId: conversation.id },
      media: file,
      lane,
    });
    return { message, job };
  }

  /**
   * The conversation if this principal may see it, else null. A conversation
   * that exists but is not granted is indistinguishable from a missing one:
   * both answer 404, so a key cannot probe who the account talks to (D3).
   */
  function visible(req, id) {
    const conversation = conversations.getConversation(id);
    if (!conversation) return null;
    if (SEES_ALL_CONVERSATIONS.has(req.principal.scope)) return conversation;
    return principals.isGranted(req.principal.id, id) ? conversation : null;
  }

  /** Public conversation plus this principal's reading position. */
  function withReadState(conversation, principalId) {
    const readSeq = principals.getReadMarker(principalId, conversation.id);
    return {
      ...publicConversation(conversation),
      lastSeq: conversation.nextSeq - 1,
      readSeq,
      unread: conversations.countInboundAfter(conversation.id, readSeq),
    };
  }

  // ── Principals ──────────────────────────────────────────────────────
  router.post("/principals", adminOnly, (req, res) => {
    const { name, scope } = req.body || {};
    let created;
    try {
      created = principals.create({ name, scope });
    } catch (err) {
      return invalid(res, err.message);
    }
    // The key is returned here and never again.
    res.status(201).json({ ok: true, principal: created.principal, key: created.key });
  });

  router.get("/principals", adminOnly, (_req, res) => {
    res.json({ ok: true, principals: principals.list() });
  });

  router.delete("/principals/:id", adminOnly, (req, res) => {
    if (!principals.revoke(req.params.id)) return notFound(res);
    res.json({ ok: true });
  });

  // ── Conversations ───────────────────────────────────────────────────
  // Opening a conversation means being able to write to someone who never
  // wrote — the unsolicited send that gets numbers flagged. Administrators may;
  // scope `agent` only where the instance enables it, under an hourly cap
  // shared by all its agents. Every opening records who did it.
  router.post("/conversations", (req, res) => {
    const { scope } = req.principal;
    const allowed = scope === "all" || (scope === "agent" && agentCanOpenConversations);
    if (!allowed) return adminOnly(req, res);

    const { address } = req.body || {};
    try {
      transport.parseAddress(address);
    } catch (err) {
      return invalid(res, `address no alcanzable por este servicio: ${err.message}`);
    }
    const existed = Boolean(conversations.findByAddress(address));

    if (!existed && scope === "agent") {
      const windowStart = new Date(Date.now() - 3_600_000).toISOString();
      const { count, oldest } = conversations.openedSince("agent", windowStart);
      if (count >= agentOpenPerHour) {
        const retryAfterSeconds = Math.min(
          3600,
          Math.max(1, Math.ceil((Date.parse(oldest) + 3_600_000 - Date.now()) / 1000))
        );
        res.set("Retry-After", String(retryAfterSeconds));
        return res.status(429).json({
          ok: false,
          error: "rate_limited",
          message: `Máximo ${agentOpenPerHour} conversaciones nuevas por hora abiertas por agentes.`,
          retryAfterSeconds,
        });
      }
    }

    const conversation = conversations.resolveConversation(address, {
      openedBy: req.principal.id,
      openedScope: scope,
    });
    res.status(existed ? 200 : 201).json({ ok: true, conversation: publicConversation(conversation) });
  });

  router.get("/conversations", (req, res) => {
    const ids = SEES_ALL_CONVERSATIONS.has(req.principal.scope)
      ? undefined
      : principals.grantedConversationIds(req.principal.id);
    const list = conversations.listConversations({ ids });
    res.json({ ok: true, conversations: list.map((c) => withReadState(c, req.principal.id)) });
  });

  router.get("/conversations/:id", (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);
    res.json({ ok: true, conversation: withReadState(conversation, req.principal.id) });
  });

  // ── Reading ─────────────────────────────────────────────────────────
  // Without `since`, reading resumes from this principal's read marker, so a
  // consumer that restarts between turns does not need to persist a cursor.
  router.get("/conversations/:id/messages", (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);

    const since = parseCount(req.query.since);
    const limit = parseCount(req.query.limit);
    if (since === null) return invalid(res, "since debe ser un entero >= 0");
    if (limit === null || limit === 0 || limit > MAX_LIMIT) {
      return invalid(res, `limit debe ser un entero entre 1 y ${MAX_LIMIT}`);
    }

    const page = conversations.readMessages(conversation.id, {
      since: since ?? principals.getReadMarker(req.principal.id, conversation.id),
      limit: limit ?? DEFAULT_LIMIT,
    });
    res.json({ ok: true, messages: page.messages.map(publicMessage), next: page.next, gap: page.gap });
  });

  // The bytes of a downloaded inbound attachment (INBOUND_MEDIA_TYPES).
  router.get("/conversations/:id/messages/:messageId/media", (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);
    const message = conversations.getMessage(req.params.messageId);
    if (!message || message.conversationId !== conversation.id) return notFound(res);

    const bytes = message.mediaId && deps.media ? deps.media.read(message.mediaId) : null;
    if (!bytes) {
      return res.status(404).json({
        ok: false,
        error: "media_not_available",
        message: "Este adjunto no se descargó: su tipo no está en INBOUND_MEDIA_TYPES, era muy grande, falló la descarga o ya se purgó.",
      });
    }
    // The mimetype was chosen by whoever sent the file. Only types a browser
    // cannot run are passed through; the rest go as opaque bytes, and every
    // file is a download that must not be sniffed or rendered.
    const base = String(message.media.mimetype || "").split(";")[0].trim().toLowerCase();
    // attachment() first: it also sets a Content-Type from the file name.
    res.attachment(message.media.name || message.id);
    res.set("Content-Type", SAFE_SERVED_TYPES.test(base) ? message.media.mimetype : "application/octet-stream");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Security-Policy", "sandbox");
    res.send(bytes);
  });

  router.post("/conversations/:id/read", (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);

    const seq = (req.body || {}).seq;
    if (!Number.isInteger(seq) || seq < 0 || seq > conversation.nextSeq - 1) {
      return invalid(res, `seq debe ser un entero entre 0 y ${conversation.nextSeq - 1}`);
    }
    const readSeq = principals.setReadMarker(req.principal.id, conversation.id, seq);
    res.json({ ok: true, readSeq });
  });

  // ── Replying ────────────────────────────────────────────────────────
  // Replies use the conversation lane: they overtake bulk sends and keep only
  // a short human-like floor (design D6). The per-conversation cap stops a
  // looping consumer from flooding a customer, which is what gets a number
  // flagged — it answers 429 instead of queueing the flood.
  // JSON {text}, or multipart with `file` and an optional `caption` (or
  // `text`). The grant is checked before the upload is read, so a file for a
  // conversation the caller cannot see is never buffered.
  router.post("/conversations/:id/messages", (req, res, next) => {
    if (!visible(req, req.params.id)) return notFound(res);
    uploadOne(req, res, (err) => {
      if (err?.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          ok: false,
          error: "file_too_large",
          message: `El archivo supera el máximo de ${maxMediaBytes} bytes.`,
        });
      }
      if (err) return invalid(res, `archivo inválido: ${err.message}`);
      next();
    });
  }, (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);

    const body = req.body || {};
    const file = req.file || null;
    const rawText = body.text ?? body.caption;
    const text = typeof rawText === "string" && rawText.trim() !== "" ? rawText : null;
    if (rawText !== undefined && typeof rawText !== "string") {
      return invalid(res, "text debe ser un string");
    }
    if (!file && text === null) {
      return invalid(res, `text es requerido (string de 1 a ${MAX_TEXT_LENGTH} caracteres) o un file`);
    }
    if (text !== null && text.length > MAX_TEXT_LENGTH) {
      return invalid(res, `text admite hasta ${MAX_TEXT_LENGTH} caracteres`);
    }
    const rawGif = body.gifPlayback;
    if (rawGif !== undefined && !["true", "false", true, false].includes(rawGif)) {
      return invalid(res, "gifPlayback admite true o false");
    }
    const gifPlayback = rawGif === true || rawGif === "true";
    const mimetype = file ? file.mimetype || "application/octet-stream" : null;
    if (gifPlayback && mimetype !== VIDEO_TYPE) {
      return invalid(res, `gifPlayback requiere un file ${VIDEO_TYPE}: convertí el GIF a mp4 (H.264, sin audio)`);
    }

    const fileType = file ? mediaType(mimetype, gifPlayback) : null;
    if ((fileType === "voice" || fileType === "audio") && text) {
      return invalid(res, "un audio no lleva caption: WhatsApp no lo muestra. Mandá el texto en otro mensaje");
    }

    if (rateLimited(res, conversation)) return;

    const media = file
      ? {
          type: fileType,
          name: file.originalname || "archivo",
          mimetype,
          size: file.size,
        }
      : null;

    const { message, job } = queueReply(conversation, {
      text,
      media,
      file: file ? { buffer: file.buffer, name: media.name, mimetype } : null,
    });
    res.status(202).json({ ok: true, message: publicMessage(message), job_id: job.id });
  });

  // ── Calls ───────────────────────────────────────────────────────────
  // WhatsApp Web cannot place a call. What it can do is create a call link:
  // it goes out as a reply, and the contact taps it to start the call with
  // this account (answered from the phone).
  router.post("/conversations/:id/call-link", async (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);
    if (typeof transport.createCallLink !== "function") {
      return res.status(501).json({ ok: false, error: "not_supported", message: "El canal no soporta links de llamada." });
    }
    const body = req.body || {};
    const type = body.type ?? "voice";
    if (type !== "voice" && type !== "video") return invalid(res, 'type admite "voice" o "video"');
    if (body.text !== undefined && typeof body.text !== "string") return invalid(res, "text debe ser un string");
    const intro = typeof body.text === "string" && body.text.trim() !== "" ? body.text : null;
    // Room for the link itself within the text limit.
    if (intro && intro.length > MAX_TEXT_LENGTH - 100) {
      return invalid(res, `text admite hasta ${MAX_TEXT_LENGTH - 100} caracteres`);
    }
    if (rateLimited(res, conversation)) return;

    const release = reserveReply(conversation.id);
    let link;
    try {
      link = await transport.createCallLink(type);
    } catch (err) {
      release();
      return res.status(502).json({
        ok: false,
        error: "call_link_failed",
        message: `WhatsApp no devolvió un link de llamada: ${err.message}`,
      });
    }
    // Recorded before the reservation is released: the slot passes from the
    // reservation to the stored reply with no gap in between.
    let queued;
    try {
      queued = queueReply(conversation, { text: intro ? `${intro}\n${link}` : link });
    } finally {
      release();
    }
    const { message, job } = queued;
    res.status(202).json({ ok: true, link, message: publicMessage(message), job_id: job.id });
  });

  // ── Webhook subscriptions ───────────────────────────────────────────
  // A principal manages its own webhooks. It only ever receives what it could
  // read anyway (see lib/webhooks.js), so no scope beyond identity is needed.
  if (deps.subscriptions) {
    const { subscriptions } = deps;

    router.post("/subscriptions", (req, res) => {
      let created;
      try {
        created = subscriptions.create({ principalId: req.principal.id, url: (req.body || {}).url });
      } catch (err) {
        return invalid(res, err.message);
      }
      // The signing secret is returned here and never again.
      res.status(201).json({ ok: true, subscription: created.subscription, secret: created.secret });
    });

    router.get("/subscriptions", (req, res) => {
      res.json({ ok: true, subscriptions: subscriptions.listFor(req.principal.id) });
    });

    router.delete("/subscriptions/:id", (req, res) => {
      const owner = req.principal.scope === "all" ? {} : { principalId: req.principal.id };
      if (!subscriptions.remove(req.params.id, owner)) return notFound(res);
      res.json({ ok: true });
    });
  }

  // ── Presence ────────────────────────────────────────────────────────
  router.post("/conversations/:id/typing", (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);
    if (!transport.capabilities().typing || typeof transport.setTyping !== "function") {
      return res.status(501).json({ ok: false, error: "not_supported", message: "El canal no soporta indicador de escritura." });
    }
    const { state, ttlSeconds = 60 } = req.body || {};
    if (state !== "composing" && state !== "paused") {
      return invalid(res, 'state debe ser "composing" o "paused"');
    }
    if (state === "paused") {
      stopTyping(conversation.id);
      presence(conversation, "paused");
      return res.json({ ok: true, state, expiresAt: null });
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 120) {
      return invalid(res, "ttlSeconds debe ser un entero entre 1 y 120");
    }
    const expiresAt = startTyping(conversation, ttlSeconds);
    res.json({ ok: true, state, expiresAt: expiresAt.toISOString() });
  });

  // Read receipts (blue ticks) on the channel. Independent of the server-side
  // read marker (POST .../read): a consumer typically sends receipts when it
  // takes a message, and moves its marker when it is done with it.
  router.post("/conversations/:id/receipts", async (req, res) => {
    const conversation = visible(req, req.params.id);
    if (!conversation) return notFound(res);
    if (!transport.capabilities().readReceipts || typeof transport.markRead !== "function") {
      return res.status(501).json({ ok: false, error: "not_supported", message: "El canal no soporta confirmaciones de lectura." });
    }
    const { upToSeq } = req.body || {};
    if (!Number.isInteger(upToSeq) || upToSeq < 0 || upToSeq > conversation.nextSeq - 1) {
      return invalid(res, `upToSeq debe ser un entero entre 0 y ${conversation.nextSeq - 1}`);
    }
    const ids = conversations.takeUnreceipted(conversation.id, upToSeq);
    if (ids.length) {
      try {
        await transport.markRead(transport.parseAddress(conversation.address), ids);
      } catch (err) {
        return res.status(502).json({ ok: false, error: "channel_error", message: err.message });
      }
    }
    res.json({ ok: true, receipted: ids.length });
  });

  // ── Grants ──────────────────────────────────────────────────────────
  router.post("/conversations/:id/grants", adminOnly, (req, res) => {
    const principalId = (req.body || {}).principal_id;
    if (typeof principalId !== "string" || principalId === "") {
      return invalid(res, "principal_id es requerido (string)");
    }
    if (!conversations.getConversation(req.params.id) || !principals.get(principalId)) {
      return notFound(res);
    }
    const { created } = principals.grant(principalId, req.params.id);
    res.status(created ? 201 : 200).json({ ok: true });
  });

  router.delete("/conversations/:id/grants/:principalId", adminOnly, (req, res) => {
    if (!principals.revokeGrant(req.params.principalId, req.params.id)) return notFound(res);
    res.json({ ok: true });
  });
}

module.exports = { mountChatApi, publicConversation, publicMessage };
