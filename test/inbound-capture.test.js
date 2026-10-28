"use strict";

const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { createInboundCapture } = require("../lib/inbound-capture");
const { createConversationStore } = require("../lib/conversation-store");
const { createMemoryTransport } = require("../lib/transport/memory");

let tmpDir;
let store;
let transport;
let logs;
let logger;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-capture-"));
  store = createConversationStore({ dbPath: path.join(tmpDir, "chat.db") });
  transport = createMemoryTransport();
  logs = [];
  logger = {
    info: (obj, msg) => logs.push({ level: "info", obj, msg }),
    error: (obj, msg) => logs.push({ level: "error", obj, msg }),
  };
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("every inbound message from the transport is persisted", () => {
  createInboundCapture({ transport, store, logger });

  transport.receive({ address: "memory:alice", text: "hola", externalId: "A" });
  transport.receive({ address: "memory:alice", text: "sigo", externalId: "B" });
  transport.receive({ address: "memory:bob", text: "otro", externalId: "C" });

  const alice = store.resolveConversation("memory:alice");
  assert.deepEqual(store.listMessages(alice.id).map((m) => [m.seq, m.text]), [[1, "hola"], [2, "sigo"]]);
  assert.equal(store.listMessages(store.resolveConversation("memory:bob").id).length, 1);
});

test("an attachment is persisted with its media metadata", () => {
  createInboundCapture({ transport, store, logger });
  const media = { type: "voice", name: null, mimetype: "audio/ogg; codecs=opus", size: 512 };
  transport.receive({ address: "memory:alice", externalId: "V", media });

  const [stored] = store.listMessages(store.resolveConversation("memory:alice").id);
  assert.equal(stored.text, null);
  assert.deepEqual(stored.media, media);
});

test("a redelivery is absorbed, not stored twice", () => {
  createInboundCapture({ transport, store, logger });
  transport.receive({ address: "memory:alice", text: "hola", externalId: "A" });
  transport.receive({ address: "memory:alice", text: "hola", externalId: "A" });
  assert.equal(store.listMessages(store.resolveConversation("memory:alice").id).length, 1);
});

test("an undecryptable message is stored, then completed by its retry", () => {
  createInboundCapture({ transport, store, logger });
  transport.receive({ address: "memory:alice", externalId: "R", status: "undecryptable" });
  transport.receive({ address: "memory:alice", externalId: "R", text: "descifrado" });

  const [msg] = store.listMessages(store.resolveConversation("memory:alice").id);
  assert.deepEqual([msg.seq, msg.status, msg.text], [1, "received", "descifrado"]);
});

test("a storage failure is logged and never thrown into the transport", () => {
  const broken = {
    recordInbound() {
      throw new Error("disk full");
    },
  };
  createInboundCapture({ transport, store: broken, logger });

  assert.doesNotThrow(() => transport.receive({ address: "memory:alice", text: "x", externalId: "A" }));
  const errors = logs.filter((l) => l.level === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].obj.err.message, /disk full/);
  assert.equal(errors[0].obj.externalId, "A");
});

test("logs carry ids and outcome, never the message text", () => {
  createInboundCapture({ transport, store, logger });
  transport.receive({ address: "memory:alice", text: "dato sensible", externalId: "A" });

  assert.equal(logs.length, 1);
  assert.equal(logs[0].obj.outcome, "created");
  assert.equal(JSON.stringify(logs).includes("dato sensible"), false);
});

test("stop() unsubscribes from the transport", () => {
  const capture = createInboundCapture({ transport, store, logger });
  capture.stop();
  transport.receive({ address: "memory:alice", text: "nadie", externalId: "A" });
  assert.equal(store.listMessages(store.resolveConversation("memory:alice").id).length, 0);
});

// Runs in a scratch cwd: config loads ./.env from the cwd, and a developer's
// local .env must not leak into this test.
function loadConfig(env) {
  const configPath = JSON.stringify(path.join(__dirname, "..", "lib", "config.js"));
  const out = execFileSync(
    process.execPath,
    ["-e", `const c=require(${configPath});console.log(JSON.stringify({i:c.INBOUND_CAPTURE,p:c.CHAT_DB_PATH,r:c.CHAT_RETENTION_DAYS,g:c.INBOUND_GROUPS}))`],
    { cwd: tmpDir, env: { PATH: process.env.PATH, ...env } }
  );
  return JSON.parse(out);
}

test("config: capture is off unless INBOUND_CAPTURE=true, and chat.db lives in DATA_DIR", () => {
  const dataDir = path.join(tmpDir, "data");
  assert.deepEqual(loadConfig({ DATA_DIR: dataDir }), { i: false, p: path.join(dataDir, "chat.db"), r: 90, g: false });
  assert.equal(loadConfig({ INBOUND_GROUPS: "true" }).g, true);
  assert.equal(loadConfig({ CHAT_RETENTION_DAYS: "7" }).r, 7);
  assert.equal(loadConfig({ DATA_DIR: dataDir, INBOUND_CAPTURE: "1" }).i, false);
  assert.equal(loadConfig({ DATA_DIR: dataDir, INBOUND_CAPTURE: "true" }).i, true);
  assert.equal(loadConfig({ CHAT_DB_PATH: path.join(tmpDir, "x.db") }).p, path.join(tmpDir, "x.db"));
});

test("onStored is called for new and completed messages, never for a duplicate", () => {
  const stored = [];
  createInboundCapture({ transport, store, logger, onStored: (event) => stored.push(event) });

  transport.receive({ address: "memory:alice", externalId: "R", status: "undecryptable" });
  transport.receive({ address: "memory:alice", externalId: "R", status: "undecryptable" });
  transport.receive({ address: "memory:alice", externalId: "R", text: "ya" });

  assert.deepEqual(stored.map((e) => e.outcome), ["created", "completed"]);
  assert.equal(stored[1].message.text, "ya");
  assert.equal(stored[1].conversation.address, "memory:alice");
});

test("a failing onStored never breaks the capture", () => {
  createInboundCapture({
    transport,
    store,
    logger,
    onStored: () => {
      throw new Error("dispatcher down");
    },
  });
  assert.doesNotThrow(() => transport.receive({ address: "memory:alice", text: "x", externalId: "A" }));
  assert.equal(store.listMessages(store.resolveConversation("memory:alice").id).length, 1);
});

test("group messages are dropped by default: not stored, not notified", () => {
  const stored = [];
  createInboundCapture({ transport, store, logger, onStored: (e) => stored.push(e) });

  transport.receive({ address: "memory:team", author: "memory:bob", text: "en el grupo", externalId: "G1", kind: "group" });
  transport.receive({ address: "memory:alice", text: "directo", externalId: "D1" });

  assert.equal(store.findByAddress("memory:team"), null, "no conversation is even created for the group");
  assert.deepEqual(stored.map((e) => e.message.text), ["directo"]);
  const skipped = logs.find((l) => l.obj?.reason === "group");
  assert.ok(skipped, "the drop is logged");
  assert.equal(JSON.stringify(skipped).includes("en el grupo"), false, "without the text");
});

test("includeGroups: true captures group messages", () => {
  createInboundCapture({ transport, store, logger, includeGroups: true });
  transport.receive({ address: "memory:team", author: "memory:bob", text: "hola", externalId: "G1", kind: "group" });
  assert.equal(store.listMessages(store.findByAddress("memory:team").id).length, 1);
});

describe("downloading attachments", () => {
  const { createMediaStore } = require("../lib/media-store");
  const VOICE = { type: "voice", name: null, mimetype: "audio/ogg; codecs=opus", size: 4 };

  function setupDownloads(options = {}) {
    const media = createMediaStore({ dir: path.join(tmpDir, "media") });
    const stored = [];
    const capture = createInboundCapture({
      transport,
      store,
      logger,
      media,
      mediaTypes: new Set(["voice", "audio"]),
      maxMediaBytes: 10,
      onStored: (event) => stored.push(event),
      ...options,
    });
    const messages = () => store.listMessages(store.resolveConversation("memory:alice").id);
    return { media, stored, capture, messages };
  }

  test("a configured type is downloaded, linked, and only then announced", async () => {
    const { media, stored, capture, messages } = setupDownloads();
    let calls = 0;
    transport.receive({
      address: "memory:alice",
      externalId: "V",
      media: VOICE,
      download: async () => (calls++, Buffer.from("opus")),
    });
    assert.equal(messages().length, 1, "stored before the download");
    assert.equal(stored.length, 0, "not announced before the download");

    await capture.settled();
    const [msg] = messages();
    assert.equal(calls, 1);
    assert.equal(media.read(msg.mediaId).toString(), "opus");
    assert.equal(stored.length, 1);
    assert.equal(stored[0].message.mediaId, msg.mediaId);
  });

  test("a type not configured is not downloaded and is announced at once", async () => {
    const { stored, capture, messages } = setupDownloads();
    let calls = 0;
    transport.receive({
      address: "memory:alice",
      externalId: "I",
      media: { type: "image", name: null, mimetype: "image/jpeg", size: 3 },
      download: async () => (calls++, Buffer.from("jpg")),
    });
    assert.equal(stored.length, 1);
    await capture.settled();
    assert.equal(calls, 0);
    assert.equal(messages()[0].mediaId, null);
  });

  test("a file over the size limit is skipped, by its declared or its real size", async () => {
    const { stored, capture, messages } = setupDownloads();
    let calls = 0;
    transport.receive({
      address: "memory:alice",
      externalId: "BIG",
      media: { ...VOICE, size: 11 },
      download: async () => (calls++, Buffer.alloc(11)),
    });
    transport.receive({
      address: "memory:alice",
      externalId: "LIES",
      media: { ...VOICE, size: null },
      download: async () => Buffer.alloc(11),
    });
    await capture.settled();
    assert.equal(calls, 0, "the declared size is enough to skip");
    assert.deepEqual(messages().map((m) => m.mediaId), [null, null]);
    assert.equal(stored.length, 2, "both are still announced");
  });

  test("the size cap is handed to download(), and at most two run at once", async () => {
    const { capture } = setupDownloads();
    const caps = [];
    let running = 0;
    let peak = 0;
    for (const id of ["A", "B", "C", "D"]) {
      transport.receive({
        address: "memory:alice",
        externalId: id,
        media: VOICE,
        download: async (options) => {
          caps.push(options);
          running++;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 10));
          running--;
          return Buffer.from("ok");
        },
      });
    }
    await capture.settled();
    assert.deepEqual(caps.map((c) => c.maxBytes), [10, 10, 10, 10]);
    assert.equal(peak, 2);
  });

  test("a stalled download times out, frees its slot, aborts, and the message is still announced", async () => {
    const { stored, capture, messages } = setupDownloads({ downloadTimeoutMs: 20 });
    const signals = [];
    const stall = (options) => {
      signals.push(options.signal);
      return new Promise(() => {});
    };
    for (const id of ["S1", "S2"]) {
      transport.receive({ address: "memory:alice", externalId: id, media: VOICE, download: stall });
    }
    transport.receive({ address: "memory:alice", externalId: "OK", media: VOICE, download: async () => Buffer.from("opus") });
    await capture.settled();

    assert.deepEqual(messages().map((m) => m.mediaId === null), [true, true, false], "the third still downloads");
    assert.equal(stored.length, 3);
    assert.ok(signals.every((s) => s.aborted), "the stalled downloads are told to stop");
    assert.equal(logs.filter((l) => l.level === "error").length, 2);
  });

  test("a failed download is logged, the message keeps no file and is still announced", async () => {
    const { stored, capture, messages } = setupDownloads();
    transport.receive({
      address: "memory:alice",
      externalId: "F",
      media: VOICE,
      download: async () => {
        throw new Error("cdn 410");
      },
    });
    await capture.settled();
    assert.equal(messages()[0].mediaId, null);
    assert.equal(stored.length, 1);
    const errors = logs.filter((l) => l.level === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].obj.err.message, /cdn 410/);
  });

  test("without a media store nothing is downloaded", async () => {
    const stored = [];
    const capture = createInboundCapture({ transport, store, logger, onStored: (e) => stored.push(e) });
    let calls = 0;
    transport.receive({ address: "memory:alice", externalId: "V", media: VOICE, download: async () => (calls++, Buffer.from("x")) });
    await capture.settled();
    assert.equal(calls, 0);
    assert.equal(stored.length, 1);
  });
});

test("config: attachment download is off by default and lives in DATA_DIR/media", () => {
  const configPath = JSON.stringify(path.join(__dirname, "..", "lib", "config.js"));
  const read = (env) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["-e", `const c=require(${configPath});console.log(JSON.stringify({t:[...c.INBOUND_MEDIA_TYPES],m:c.INBOUND_MEDIA_MAX_MB,d:c.MEDIA_DIR}))`],
        { cwd: tmpDir, env: { PATH: process.env.PATH, ...env } }
      )
    );
  const dataDir = path.join(tmpDir, "data");
  assert.deepEqual(read({ DATA_DIR: dataDir }), { t: [], m: 16, d: path.join(dataDir, "media") });
  assert.deepEqual(read({ INBOUND_MEDIA_TYPES: " voice, audio ,," }).t, ["voice", "audio"]);
  assert.equal(read({ INBOUND_MEDIA_MAX_MB: "5" }).m, 5);
  assert.throws(() => read({ INBOUND_MEDIA_TYPES: "voice,mp3" }), /INBOUND_MEDIA_TYPES/);
  assert.deepEqual(read({ INBOUND_MEDIA_TYPES: "all" }).t.sort(), [
    "audio",
    "document",
    "gif",
    "image",
    "sticker",
    "video",
    "voice",
  ]);
});
