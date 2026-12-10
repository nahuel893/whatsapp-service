"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { createBaileysTransport, readCapped } = require("../../lib/transport/baileys");
const { runTransportContract } = require("./contract-suite");

const PHONE = "5490000000000";

/**
 * Stand-in for the manager returned by lib/baileys.js createManager(): the
 * adapter only ever sees this surface, never the Baileys module itself.
 */
function createFakeManager({ groups = { "123@g.us": { id: "123@g.us", subject: "Equipo Ventas" } } } = {}) {
  let connected = false;
  let phone = null;
  let counter = 0;
  const handlers = new Set();
  const sent = [];
  const calls = { connect: 0, disconnect: 0, groupFetch: 0 };

  const sock = {
    async sendMessage(jid, content) {
      sent.push({ jid, content });
      return { key: { id: `WA-${++counter}` } };
    },
    async groupFetchAllParticipating() {
      calls.groupFetch++;
      return groups;
    },
  };

  const manager = {
    async connect() {
      calls.connect++;
    },
    async disconnect() {
      calls.disconnect++;
      connected = false;
    },
    getStatus() {
      return { connected, phone, connectedAt: connected ? 1 : null };
    },
    getSock() {
      return sock;
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };

  return {
    manager,
    sent,
    calls,
    open() {
      connected = true;
      phone = PHONE;
    },
    emit(event) {
      for (const handler of handlers) handler(event);
    },
    upsert(messages, type = "notify") {
      for (const handler of handlers) handler({ type: "messages.upsert", data: { messages, type } });
    },
  };
}

/** Provider-shaped content back to the domain shape, for the contract suite. */
function toDomainContent(content) {
  if ("text" in content) return { text: content.text };
  if ("image" in content) {
    return { image: { data: content.image, mimetype: content.mimetype }, caption: content.caption };
  }
  if ("video" in content) {
    return {
      video: { data: content.video, mimetype: content.mimetype },
      caption: content.caption,
      ...(content.gifPlayback ? { gifPlayback: true } : {}),
    };
  }
  if ("audio" in content) {
    return { audio: { data: content.audio, mimetype: content.mimetype }, ...(content.ptt ? { ptt: true } : {}) };
  }
  return {
    document: { data: content.document, fileName: content.fileName, mimetype: content.mimetype },
    caption: content.caption,
  };
}

let injected = 0;

/** Builds the upsert WhatsApp would deliver for a text coming from `uri`. */
function inboundFor(uri, text) {
  const id = `IN-${++injected}`;
  const messageTimestamp = 1_767_225_600; // 2026-01-01T00:00:00Z, in seconds
  if (uri.startsWith("whatsapp:group:")) {
    return {
      key: {
        id,
        fromMe: false,
        remoteJid: `${uri.slice("whatsapp:group:".length)}@g.us`,
        participant: "777@lid",
        participantAlt: "5491111111111@s.whatsapp.net",
      },
      message: { conversation: text },
      messageTimestamp,
    };
  }
  return {
    key: {
      id,
      fromMe: false,
      remoteJid: "100000000000000@lid",
      remoteJidAlt: `${uri.slice("whatsapp:+".length)}@s.whatsapp.net`,
    },
    message: { conversation: text },
    messageTimestamp,
  };
}

runTransportContract("BaileysTransport (mocked socket)", async () => {
  const fake = createFakeManager();
  const transport = createBaileysTransport(fake.manager);
  return {
    transport,
    addresses: [`whatsapp:+${PHONE}`, "whatsapp:group:120363000000000000", "whatsapp:lid:100000000000000"],
    foreignAddresses: ["memory:alice", "whatsapp:", "whatsapp:5490000000000", "whatsapp:+54 9", "whatsapp:group:"],
    open: async () => fake.open(),
    inject: async (uri, text) => fake.upsert([inboundFor(uri, text)]),
    lastSent: () => {
      const { jid, content } = fake.sent.at(-1);
      return { address: transport.formatAddress({ jid }), content: toDomainContent(content) };
    },
  };
});

describe("BaileysTransport — provider specifics", () => {
  test("status() reports the paired phone as a whatsapp: identity", () => {
    const fake = createFakeManager();
    const transport = createBaileysTransport(fake.manager);
    fake.open();
    assert.deepEqual(transport.status(), { connected: true, identity: `whatsapp:+${PHONE}` });
  });

  test("connect() and disconnect() delegate to the manager", async () => {
    const fake = createFakeManager();
    const transport = createBaileysTransport(fake.manager);
    await transport.connect();
    await transport.disconnect();
    assert.deepEqual([fake.calls.connect, fake.calls.disconnect], [1, 1]);
  });

  test("send() hands Baileys exactly the content shapes used today", async () => {
    const fake = createFakeManager();
    const transport = createBaileysTransport(fake.manager);
    const addr = { jid: `${PHONE}@s.whatsapp.net` };

    await transport.send(addr, { text: "hola" });
    await transport.send(addr, { image: { data: Buffer.from("p"), mimetype: "image/png" }, caption: "c" });
    await transport.send(addr, {
      document: { data: Buffer.from("x"), fileName: "a.xlsx", mimetype: "application/x" },
      caption: "d",
    });

    assert.deepEqual(fake.sent[0].content, { text: "hola" });
    assert.deepEqual(Object.keys(fake.sent[1].content).sort(), ["caption", "image", "mimetype"]);
    assert.deepEqual(Object.keys(fake.sent[2].content).sort(), ["caption", "document", "fileName", "mimetype"]);
  });

  test("send() hands Baileys a video, and a gif as a video with gifPlayback", async () => {
    const fake = createFakeManager();
    const transport = createBaileysTransport(fake.manager);
    const addr = { jid: `${PHONE}@s.whatsapp.net` };

    await transport.send(addr, { video: { data: Buffer.from("v"), mimetype: "video/mp4" }, caption: "c" });
    await transport.send(addr, { video: { data: Buffer.from("g"), mimetype: "video/mp4" }, caption: "", gifPlayback: true });

    assert.deepEqual(Object.keys(fake.sent[0].content).sort(), ["caption", "mimetype", "video"]);
    assert.deepEqual(fake.sent[1].content, {
      video: Buffer.from("g"),
      caption: "",
      mimetype: "video/mp4",
      gifPlayback: true,
    });
  });

  test("send() hands Baileys an audio, and a voice note flagged ptt", async () => {
    const fake = createFakeManager();
    const transport = createBaileysTransport(fake.manager);
    const addr = { jid: `${PHONE}@s.whatsapp.net` };

    await transport.send(addr, { audio: { data: Buffer.from("a"), mimetype: "audio/mpeg" } });
    await transport.send(addr, { audio: { data: Buffer.from("v"), mimetype: "audio/ogg; codecs=opus" }, ptt: true });

    assert.deepEqual(fake.sent[0].content, { audio: Buffer.from("a"), mimetype: "audio/mpeg" });
    assert.deepEqual(fake.sent[1].content, {
      audio: Buffer.from("v"),
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
    });
  });

  test("send() still returns an id when Baileys resolves without a message", async () => {
    const fake = createFakeManager();
    fake.manager.getSock().sendMessage = async () => undefined;
    const transport = createBaileysTransport(fake.manager);
    const { externalId } = await transport.send({ jid: `${PHONE}@s.whatsapp.net` }, { text: "x" });
    assert.equal(typeof externalId, "string");
    assert.ok(externalId.length > 0);
  });

  test("send() rejects content it does not know", async () => {
    const transport = createBaileysTransport(createFakeManager().manager);
    await assert.rejects(transport.send({ jid: "1@s.whatsapp.net" }, { sticker: {} }));
  });

  test("formatAddress() drops the device suffix of a JID", () => {
    const transport = createBaileysTransport(createFakeManager().manager);
    assert.equal(transport.formatAddress({ jid: `${PHONE}:12@s.whatsapp.net` }), `whatsapp:+${PHONE}`);
  });

  describe("inbound mapping", () => {
    function setup() {
      const fake = createFakeManager();
      const transport = createBaileysTransport(fake.manager);
      const received = [];
      transport.onMessage((msg) => received.push(msg));
      return { fake, received };
    }

    test("a DM addressed by LID is reported by phone when WhatsApp provides it", () => {
      const { fake, received } = setup();
      fake.upsert([inboundFor(`whatsapp:+${PHONE}`, "hola")]);
      assert.equal(received[0].address, `whatsapp:+${PHONE}`);
      assert.equal(received[0].author, `whatsapp:+${PHONE}`);
      assert.equal(received[0].kind, "direct");
      assert.equal(received[0].at, "2026-01-01T00:00:00.000Z");
    });

    test("a DM with no phone alternative keeps the LID address", () => {
      const { fake, received } = setup();
      fake.upsert([{ key: { id: "A", remoteJid: "100000000000000@lid" }, message: { conversation: "x" } }]);
      assert.equal(received[0].address, "whatsapp:lid:100000000000000");
    });

    test("a group message has the group as address and the sender as author", () => {
      const { fake, received } = setup();
      fake.upsert([inboundFor("whatsapp:group:123", "hola grupo")]);
      assert.equal(received[0].address, "whatsapp:group:123");
      assert.equal(received[0].author, "whatsapp:+5491111111111");
      assert.equal(received[0].kind, "group");
    });

    test("text is read from extended text and from media captions", () => {
      const { fake, received } = setup();
      fake.upsert([
        { key: { id: "A", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { extendedTextMessage: { text: "link" } } },
        { key: { id: "B", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { imageMessage: { caption: "foto" } } },
        { key: { id: "C", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { documentMessage: { caption: "doc" } } },
        { key: { id: "D", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { stickerMessage: {} } },
      ]);
      assert.deepEqual(received.map((m) => m.text), ["link", "foto", "doc", null]);
    });

    test("media is reported by type, with name, mimetype and size", () => {
      const { fake, received } = setup();
      const jid = `${PHONE}@s.whatsapp.net`;
      fake.upsert([
        { key: { id: "A", remoteJid: jid }, message: { conversation: "solo texto" } },
        { key: { id: "B", remoteJid: jid }, message: { imageMessage: { mimetype: "image/jpeg", fileLength: 2048 } } },
        { key: { id: "C", remoteJid: jid }, message: { videoMessage: { mimetype: "video/mp4", fileLength: { toNumber: () => 9000 } } } },
        { key: { id: "D", remoteJid: jid }, message: { videoMessage: { mimetype: "video/mp4", gifPlayback: true } } },
        { key: { id: "E", remoteJid: jid }, message: { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true, fileLength: 512 } } },
        { key: { id: "F", remoteJid: jid }, message: { audioMessage: { mimetype: "audio/mpeg" } } },
        { key: { id: "G", remoteJid: jid }, message: { documentMessage: { mimetype: "application/pdf", fileName: "presupuesto.pdf", fileLength: 100 } } },
        { key: { id: "H", remoteJid: jid }, message: { stickerMessage: { mimetype: "image/webp" } } },
      ]);
      assert.deepEqual(
        received.map((m) => m.media),
        [
          null,
          { type: "image", name: null, mimetype: "image/jpeg", size: 2048 },
          { type: "video", name: null, mimetype: "video/mp4", size: 9000 },
          { type: "gif", name: null, mimetype: "video/mp4", size: null },
          { type: "voice", name: null, mimetype: "audio/ogg; codecs=opus", size: 512 },
          { type: "audio", name: null, mimetype: "audio/mpeg", size: null },
          { type: "document", name: "presupuesto.pdf", mimetype: "application/pdf", size: 100 },
          { type: "sticker", name: null, mimetype: "image/webp", size: null },
        ]
      );
    });

    test("an attachment carries download(), which fetches it through Baileys", async () => {
      const fake = createFakeManager();
      const asked = [];
      const transport = createBaileysTransport(fake.manager, {
        downloadMedia: async (waMessage) => (asked.push(waMessage), Buffer.from("opus")),
      });
      const received = [];
      transport.onMessage((msg) => received.push(msg));
      const voice = { key: { id: "V", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { audioMessage: { ptt: true } } };
      fake.upsert([voice, { key: { id: "T", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { conversation: "x" } }]);

      assert.equal(typeof received[0].download, "function");
      assert.equal((await received[0].download()).toString(), "opus");
      assert.equal(asked[0], voice, "Baileys gets the message exactly as delivered");
      assert.equal("download" in received[1], false, "no download without an attachment");
    });

    test("an incoming call offer is reported once, by phone, with its type", () => {
      const { fake, received } = setup();
      const call = (status, extra = {}) => ({
        type: "call",
        data: [
          {
            id: "CALL1",
            chatId: "100000000000000@lid",
            from: "100000000000000@lid",
            callerPn: `${PHONE}@s.whatsapp.net`,
            date: new Date("2026-01-01T00:00:00Z"),
            status,
            offline: false,
            ...extra,
          },
        ],
      });
      fake.emit(call("offer", { isVideo: false }));
      fake.emit(call("ringing"));
      fake.emit(call("timeout"));
      fake.emit(call("offer", { id: "CALL2", isVideo: true }));
      fake.emit(call("offer", { id: "CALL3", isGroup: true, groupJid: "123@g.us" }));

      assert.equal(received.length, 2, "only offers, and no group calls");
      assert.deepEqual(received[0], {
        externalId: "call-CALL1",
        address: `whatsapp:+${PHONE}`,
        author: `whatsapp:+${PHONE}`,
        text: null,
        media: null,
        call: { type: "voice" },
        status: "received",
        kind: "direct",
        at: "2026-01-01T00:00:00.000Z",
      });
      assert.deepEqual(received[1].call, { type: "video" });
    });

    test("createCallLink() returns the link URL for a voice or video call", async () => {
      const fake = createFakeManager();
      const asked = [];
      fake.manager.getSock().createCallLink = async (type) => (asked.push(type), "TOK");
      const transport = createBaileysTransport(fake.manager);
      assert.equal(await transport.createCallLink("voice"), "https://call.whatsapp.com/voice/TOK");
      assert.equal(await transport.createCallLink("video"), "https://call.whatsapp.com/video/TOK");
      assert.deepEqual(asked, ["audio", "video"]);
      fake.manager.getSock().createCallLink = async () => undefined;
      await assert.rejects(transport.createCallLink("voice"), /link/);
    });

    test("download() passes the size cap on, and readCapped stops a stream past it", async () => {
      const { Readable } = require("node:stream");
      const fake = createFakeManager();
      const caps = [];
      const transport = createBaileysTransport(fake.manager, {
        downloadMedia: async (_waMessage, options) => (caps.push(options), Buffer.from("x")),
      });
      const received = [];
      transport.onMessage((msg) => received.push(msg));
      fake.upsert([{ key: { id: "V", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { audioMessage: {} } }]);
      await received[0].download({ maxBytes: 10 });
      assert.deepEqual(caps, [{ maxBytes: 10 }]);

      let pulled = 0;
      const endless = new Readable({
        read() {
          pulled++;
          this.push(Buffer.alloc(4));
        },
      });
      await assert.rejects(readCapped(endless, 10), /10 bytes/);
      assert.ok(pulled < 10, "stops reading once over the cap");
      assert.equal((await readCapped(Readable.from([Buffer.from("ab"), Buffer.from("c")]), 10)).toString(), "abc");

      const controller = new AbortController();
      const stalled = new Readable({ read() {} });
      const pending = readCapped(stalled, 10, controller.signal);
      controller.abort(new Error("timed out"));
      await assert.rejects(pending, /timed out/);
      assert.equal(stalled.destroyed, true);
    });

    test("wrapped content (caption document, view once, disappearing chat) is unwrapped", () => {
      const { fake, received } = setup();
      const jid = `${PHONE}@s.whatsapp.net`;
      fake.upsert([
        {
          key: { id: "A", remoteJid: jid },
          message: { documentWithCaptionMessage: { message: { documentMessage: { caption: "ver", fileName: "a.xlsx", mimetype: "application/vnd.ms-excel" } } } },
        },
        { key: { id: "B", remoteJid: jid }, message: { viewOnceMessageV2: { message: { imageMessage: { caption: "una vez", mimetype: "image/jpeg" } } } } },
        { key: { id: "C", remoteJid: jid }, message: { ephemeralMessage: { message: { extendedTextMessage: { text: "temporal" } } } } },
      ]);
      assert.deepEqual(received.map((m) => m.text), ["ver", "una vez", "temporal"]);
      assert.deepEqual(received.map((m) => m.media?.type ?? null), ["document", "image", null]);
    });

    test("a message Baileys could not decrypt is reported as undecryptable", () => {
      const { fake, received } = setup();
      fake.upsert([
        {
          key: { id: "X", remoteJid: "100000000000000@lid", remoteJidAlt: `${PHONE}@s.whatsapp.net` },
          messageStubType: 2, // proto.WebMessageInfo.StubType.CIPHERTEXT
          messageStubParameters: ["Bad MAC"],
          messageTimestamp: 1_767_225_600,
        },
      ]);
      assert.equal(received.length, 1);
      assert.deepEqual(received[0], {
        externalId: "X",
        address: `whatsapp:+${PHONE}`,
        author: `whatsapp:+${PHONE}`,
        text: null,
        media: null,
        status: "undecryptable",
        kind: "direct",
        at: "2026-01-01T00:00:00.000Z",
      });
    });

    test("other stubs without content are still ignored", () => {
      const { fake, received } = setup();
      fake.upsert([{ key: { id: "Y", remoteJid: `${PHONE}@s.whatsapp.net` }, messageStubType: 20 }]);
      assert.equal(received.length, 0);
    });

    test("a Long-like timestamp is converted", () => {
      const { fake, received } = setup();
      fake.upsert([
        {
          key: { id: "A", remoteJid: `${PHONE}@s.whatsapp.net` },
          message: { conversation: "x" },
          messageTimestamp: { toNumber: () => 1_767_225_600 },
        },
      ]);
      assert.equal(received[0].at, "2026-01-01T00:00:00.000Z");
    });

    test("own messages, status broadcasts and non-message events are ignored", () => {
      const { fake, received } = setup();
      fake.upsert([
        { key: { id: "A", fromMe: true, remoteJid: `${PHONE}@s.whatsapp.net` }, message: { conversation: "eco" } },
        { key: { id: "B", remoteJid: "status@broadcast" }, message: { conversation: "estado" } },
        { key: { id: "C", remoteJid: `${PHONE}@s.whatsapp.net` } },
      ]);
      fake.upsert([{ key: { id: "D", fromMe: true, remoteJid: `${PHONE}@s.whatsapp.net` }, message: { conversation: "eco" } }], "append");
      fake.emit({ connection: "open" });
      assert.equal(received.length, 0);
    });

    test("messages that arrived while offline (upsert type append) are delivered", () => {
      // Baileys emits stanzas carrying the offline attribute as "append".
      const { fake, received } = setup();
      fake.upsert([{ key: { id: "D", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { conversation: "mientras estabas caído" } }], "append");
      assert.equal(received.length, 1);
      assert.equal(received[0].externalId, "D");
      assert.equal(received[0].text, "mientras estabas caído");
    });

    test("signalling messages with nothing to read (reactions, edits, album headers) are ignored", () => {
      const { fake, received } = setup();
      const jid = `${PHONE}@s.whatsapp.net`;
      fake.upsert([
        { key: { id: "R", remoteJid: jid }, message: { reactionMessage: { text: "👍" }, messageContextInfo: {} } },
        { key: { id: "P", remoteJid: jid }, message: { protocolMessage: { type: 14, editedMessage: { conversation: "editado" } } } },
        { key: { id: "L", remoteJid: jid }, message: { albumMessage: { expectedImageCount: 3 }, messageContextInfo: {} } },
        { key: { id: "S", remoteJid: "123@g.us", participant: jid }, message: { senderKeyDistributionMessage: {} } },
        { key: { id: "U", remoteJid: jid }, message: { pollUpdateMessage: {} } },
        { key: { id: "K", remoteJid: jid }, message: { keepInChatMessage: {} } },
        { key: { id: "N", remoteJid: jid }, message: { pinInChatMessage: {} } },
        { key: { id: "E", remoteJid: jid }, message: { encReactionMessage: {} } },
      ]);
      assert.equal(received.length, 0);
    });

    test("an album's images, and messages of a kind the port cannot read yet, are still delivered", () => {
      // Each album image is its own message; a location or a contact card
      // has no text or attachment the port reads, but the contact did write.
      const { fake, received } = setup();
      const jid = `${PHONE}@s.whatsapp.net`;
      fake.upsert([
        { key: { id: "I", remoteJid: jid }, message: { imageMessage: { mimetype: "image/jpeg" }, messageContextInfo: {} } },
        { key: { id: "G", remoteJid: "123@g.us", participant: jid }, message: { conversation: "hola", senderKeyDistributionMessage: {} } },
        { key: { id: "O", remoteJid: jid }, message: { locationMessage: { degreesLatitude: -24.8 } } },
        { key: { id: "C", remoteJid: jid }, message: { contactMessage: { displayName: "Ana" } } },
      ]);
      assert.deepEqual(received.map((m) => m.externalId), ["I", "G", "O", "C"]);
    });

    test("upsert types other than notify and append are ignored", () => {
      const { fake, received } = setup();
      fake.upsert([{ key: { id: "E", remoteJid: `${PHONE}@s.whatsapp.net` }, message: { conversation: "x" } }], "replace");
      assert.equal(received.length, 0);
    });

    test("a throwing handler does not stop the ones registered after it", () => {
      const fake = createFakeManager();
      const transport = createBaileysTransport(fake.manager, { logger: { warn() {} } });
      const received = [];
      transport.onMessage(() => {
        throw new Error("boom");
      });
      transport.onMessage((msg) => received.push(msg));
      fake.upsert([inboundFor(`whatsapp:+${PHONE}`, "hola")]);
      assert.equal(received.length, 1);
    });

    test("a rejecting async handler is contained, not left unhandled", async () => {
      const fake = createFakeManager();
      const warnings = [];
      const transport = createBaileysTransport(fake.manager, { logger: { warn: (m) => warnings.push(m) } });
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        transport.onMessage(async () => {
          throw new Error("async boom");
        });
        fake.upsert([inboundFor(`whatsapp:+${PHONE}`, "hola")]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      assert.deepEqual(unhandled, []);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /async boom/);
    });
  });

  describe("typing and read receipts", () => {
    test("setTyping sends a presence update to the chat", async () => {
      const fake = createFakeManager();
      const calls = [];
      fake.manager.getSock().sendPresenceUpdate = async (state, jid) => calls.push([state, jid]);
      const transport = createBaileysTransport(fake.manager);
      await transport.setTyping({ jid: `${PHONE}@s.whatsapp.net` }, "composing");
      await transport.setTyping({ jid: `${PHONE}@s.whatsapp.net` }, "paused");
      assert.deepEqual(calls, [["composing", `${PHONE}@s.whatsapp.net`], ["paused", `${PHONE}@s.whatsapp.net`]]);
    });

    test("setTyping rejects any other state", async () => {
      const transport = createBaileysTransport(createFakeManager().manager);
      await assert.rejects(transport.setTyping({ jid: "1@s.whatsapp.net" }, "recording"));
    });

    test("markRead uses the exact key WhatsApp delivered, LID included", async () => {
      const fake = createFakeManager();
      const reads = [];
      fake.manager.getSock().readMessages = async (keys) => reads.push(...keys);
      const transport = createBaileysTransport(fake.manager);
      transport.onMessage(() => {});
      fake.upsert([inboundFor(`whatsapp:+${PHONE}`, "hola")]);
      const [{ externalId }] = [{ externalId: `IN-${injected}` }];

      await transport.markRead(transport.parseAddress(`whatsapp:+${PHONE}`), [externalId]);
      assert.deepEqual(reads, [{ remoteJid: "100000000000000@lid", id: externalId, fromMe: false }]);
    });

    test("markRead falls back to the address for ids it never saw (e.g. after a restart)", async () => {
      const fake = createFakeManager();
      const reads = [];
      fake.manager.getSock().readMessages = async (keys) => reads.push(...keys);
      const transport = createBaileysTransport(fake.manager);
      await transport.markRead({ jid: `${PHONE}@s.whatsapp.net` }, ["OLD-1"]);
      assert.deepEqual(reads, [{ remoteJid: `${PHONE}@s.whatsapp.net`, id: "OLD-1", fromMe: false }]);
    });
  });

  describe("resolveLegacyTarget() — addressing of the pre-port endpoints", () => {
    test("keeps the rules the golden tests freeze", async () => {
      const transport = createBaileysTransport(createFakeManager().manager);
      const cases = [
        ["5490000000000", `${PHONE}@s.whatsapp.net`],
        ["+54 9 000-000-0000", `${PHONE}@s.whatsapp.net`],
        ["120363000000000000@g.us", "120363000000000000@g.us"],
        ["100000000000000@lid", "100000000000000@lid"],
        ["equipo VENTAS", "123@g.us"],
      ];
      for (const [raw, jid] of cases) {
        assert.deepEqual(await transport.resolveLegacyTarget(raw), { jid }, raw);
      }
    });

    test("an unknown group name rejects instead of inventing a JID", async () => {
      const transport = createBaileysTransport(createFakeManager().manager);
      await assert.rejects(transport.resolveLegacyTarget("Grupo Fantasma"), /No existe un grupo llamado/);
    });

    test("a failed group fetch rejects with the reason", async () => {
      const fake = createFakeManager();
      fake.manager.getSock().groupFetchAllParticipating = async () => {
        throw new Error("rate-overlimit");
      };
      const transport = createBaileysTransport(fake.manager);
      await assert.rejects(
        transport.resolveLegacyTarget("Equipo Ventas"),
        /No se pudo leer la lista de grupos.*rate-overlimit/
      );
    });

    test("the group list is fetched once for a burst of sends", async () => {
      const fake = createFakeManager();
      const transport = createBaileysTransport(fake.manager);
      for (let i = 0; i < 5; i++) await transport.resolveLegacyTarget("Equipo Ventas");
      assert.equal(fake.calls.groupFetch, 1);
    });
  });
});
