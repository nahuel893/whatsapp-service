/*
 * Starts the full HTTP stack (router + chat API) over temporary stores, for
 * the chat tests. Not used by test/golden/*, which keeps its own frozen harness.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const { createJobStore } = require("../../lib/job-store");
const { createMessageQueue } = require("../../lib/message-queue");
const { createRouter } = require("../../lib/api");
const { createConversationStore } = require("../../lib/conversation-store");
const { createPrincipalStore } = require("../../lib/principal-store");
const { createSubscriptionStore } = require("../../lib/subscription-store");
const { createMediaStore } = require("../../lib/media-store");

const ADMIN = "admin-key";

/**
 * Baileys manager stand-in. `sent` records every provider-level send;
 * setting `failSends` makes them reject.
 */
function fakeManager() {
  let counter = 0;
  const control = { sent: [], presence: [], reads: [], callLinks: [], callLinkToken: "TOKEN123", failSends: false, connected: true };
  const sock = {
    async sendMessage(jid, content) {
      if (control.failSends) throw new Error("socket closed");
      control.sent.push({ jid, content });
      return { key: { id: `WA-${++counter}` } };
    },
    async groupFetchAllParticipating() {
      return {};
    },
    async sendPresenceUpdate(state, jid) {
      control.presence.push({ state, jid, at: Date.now() });
    },
    async readMessages(keys) {
      control.reads.push(...keys);
    },
    async createCallLink(type) {
      control.callLinks.push(type);
      if (control.callLinkDelayMs) await new Promise((r) => setTimeout(r, control.callLinkDelayMs));
      return control.callLinkToken;
    },
  };
  const manager = {
    getStatus: () => ({ connected: control.connected, phone: "5490000000000", connectedAt: 1 }),
    getSock: () => sock,
    onEvent: () => () => {},
    async connect() {},
  };
  return { manager, control };
}

async function startChatApp({
  apiKey = ADMIN,
  maxRepliesPerMinute,
  connectTimeoutMs,
  maxMediaBytes,
  agentCanOpenConversations,
  agentOpenPerHour,
  typingRenewMs,
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-admin-"));
  const chatDb = path.join(tmpDir, "chat.db");
  const conversations = createConversationStore({ dbPath: chatDb });
  const principals = createPrincipalStore({ dbPath: chatDb });
  const subscriptions = createSubscriptionStore({ dbPath: chatDb });
  const store = createJobStore({ dbPath: path.join(tmpDir, "queue.db") });
  const media = createMediaStore({ dir: path.join(tmpDir, "media") });
  const queue = createMessageQueue({
    store,
    minDelayMs: 0,
    maxDelayMs: 0,
    conversationMinDelayMs: 0,
    conversationMaxDelayMs: 0,
  });
  const { manager, control } = fakeManager();

  const app = express();
  app.use(createRouter(manager, queue, {
    apiKey,
    principals,
    conversations,
    subscriptions,
    maxRepliesPerMinute,
    connectTimeoutMs,
    maxMediaBytes,
    agentCanOpenConversations,
    agentOpenPerHour,
    typingRenewMs,
    media,
  }));
  queue.start();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, pathname, { key, body } = {}) {
    const headers = {};
    if (key) headers["x-api-key"] = key;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text; // Express' own 404 page is HTML
    }
    return { status: res.status, body: parsed };
  }

  /** Resolves when the queue is idle. */
  async function drained() {
    for (let i = 0; i < 1000; i++) {
      const s = queue.getStatus();
      if (s.pending === 0 && !s.processing) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("queue did not drain");
  }

  return {
    base,
    call,
    drained,
    sent: control.sent,
    control,
    principals,
    conversations,
    subscriptions,
    media,
    jobs: store,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      subscriptions.close();
      principals.close();
      conversations.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

module.exports = { ADMIN, startChatApp };
