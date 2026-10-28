/**
 * Config — Centralized env var loader with defaults.
 *
 * All configuration comes from environment variables, so the same image runs
 * under systemd, Docker, or bare `node index.js`. A local `.env` is loaded
 * when present (Node's built-in loader — no dependency).
 * No hardcoded paths to any external project.
 */
"use strict";

const path = require("path");

// Optional local .env. Absent in production deployments, where the platform
// injects the environment directly.
try {
  process.loadEnvFile();
} catch {
  // No .env file — every value below falls back to its default.
}

const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");

const MEDIA_TYPES = new Set(["image", "video", "gif", "audio", "voice", "document", "sticker"]);

/**
 * "voice, audio" → Set{"voice", "audio"}; "all" → every type. An unknown
 * type fails at startup.
 */
function mediaTypes(raw) {
  const types = (raw || "").split(",").map((t) => t.trim()).filter(Boolean);
  if (types.length === 1 && types[0] === "all") return new Set(MEDIA_TYPES);
  for (const t of types) {
    if (!MEDIA_TYPES.has(t)) {
      throw new Error(`INBOUND_MEDIA_TYPES: tipo desconocido "${t}" (válidos: ${[...MEDIA_TYPES].join(", ")})`);
    }
  }
  return new Set(types);
}

module.exports = {
  /** HTTP port for the Express API */
  PORT: parseInt(process.env.PORT || "3001", 10),

  /**
   * Address to bind. Defaults to every interface, matching the previous
   * behaviour and what a container needs. Set 127.0.0.1 to restrict it.
   */
  HOST: process.env.HOST || "0.0.0.0",

  /** Directory for Baileys multi-file auth state (session persistence) */
  SESSION_DIR: path.resolve(process.env.SESSION_DIR || "./session"),

  /** Directory for service state that is not WhatsApp auth (the job database) */
  DATA_DIR,

  /** SQLite file backing the outbound message queue */
  QUEUE_DB_PATH: path.resolve(process.env.QUEUE_DB_PATH || path.join(DATA_DIR, "queue.db")),

  /** SQLite file holding conversations and inbound messages */
  CHAT_DB_PATH: path.resolve(process.env.CHAT_DB_PATH || path.join(DATA_DIR, "chat.db")),

  /**
   * Persist inbound messages. Off by default: turning it on starts writing
   * every chat of the paired number to disk, which nobody opted into before.
   */
  INBOUND_CAPTURE: process.env.INBOUND_CAPTURE === "true",

  /**
   * Capture group messages too. Off by default: group messages are dropped
   * before storage, so no consumer ever sees or answers them.
   */
  INBOUND_GROUPS: process.env.INBOUND_GROUPS === "true",

  /**
   * Inbound attachment types whose bytes are downloaded (media.type values,
   * comma-separated, or "all"). Empty by default: only the metadata is stored.
   */
  INBOUND_MEDIA_TYPES: mediaTypes(process.env.INBOUND_MEDIA_TYPES),

  /** Downloaded attachments larger than this are not kept */
  INBOUND_MEDIA_MAX_MB: parseInt(process.env.INBOUND_MEDIA_MAX_MB || "16", 10),

  /** Directory of the downloaded attachments */
  MEDIA_DIR: path.resolve(process.env.MEDIA_DIR || path.join(DATA_DIR, "media")),

  /**
   * Days of conversation history to keep. Older messages are purged and the
   * purged range is reported to readers as a gap.
   */
  CHAT_RETENTION_DAYS: parseInt(process.env.CHAT_RETENTION_DAYS || "90", 10),

  /** Days of finished jobs to keep before pruning */
  QUEUE_RETENTION_DAYS: parseInt(process.env.QUEUE_RETENTION_DAYS || "30", 10),

  /** Shared secret required by every endpoint except /health. Empty = open. */
  API_KEY: process.env.API_KEY || "",

  /** Runtime environment */
  NODE_ENV: process.env.NODE_ENV || "production",

  /** Delay bounds for outbound WhatsApp message queue */
  MESSAGE_QUEUE_MIN_DELAY_MS: parseInt(process.env.MESSAGE_QUEUE_MIN_DELAY_MS || "60000", 10),
  MESSAGE_QUEUE_MAX_DELAY_MS: parseInt(process.env.MESSAGE_QUEUE_MAX_DELAY_MS || "120000", 10),

  /**
   * Conversation lane (replies): human-like floor between a reply and the
   * previous send. Replies overtake bulk sends; bulk pacing is unaffected.
   */
  CONVERSATION_MIN_DELAY_MS: parseInt(process.env.CONVERSATION_MIN_DELAY_MS || "1500", 10),
  CONVERSATION_MAX_DELAY_MS: parseInt(process.env.CONVERSATION_MAX_DELAY_MS || "4000", 10),

  /**
   * Let scope `agent` open conversations with contacts who never wrote
   * (POST /conversations). Off by default: unsolicited sends are what gets a
   * number flagged. When on, the first message to such a contact takes the
   * bulk lane, and openings are capped per hour across all agents.
   */
  AGENT_OPEN_CONVERSATIONS: process.env.AGENT_OPEN_CONVERSATIONS === "true",
  AGENT_OPEN_PER_HOUR: parseInt(process.env.AGENT_OPEN_PER_HOUR || "10", 10),

  /** Size cap of a file sent in a reply, in megabytes */
  CHAT_MAX_MEDIA_MB: parseInt(process.env.CHAT_MAX_MEDIA_MB || "16", 10),

  /** Replies accepted per conversation per minute before answering 429 */
  CONVERSATION_MAX_PER_MINUTE: parseInt(process.env.CONVERSATION_MAX_PER_MINUTE || "20", 10),

  /** Delay after WhatsApp connection opens before first outbound send */
  WHATSAPP_WARMUP_MS: parseInt(process.env.WHATSAPP_WARMUP_MS || "0", 10),

  /** Whether to print QR to terminal on first auth */
  get printQR() {
    return this.NODE_ENV !== "production" || process.env.PRINT_QR === "true";
  },
};
