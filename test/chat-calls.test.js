/*
 * Calls: WhatsApp Web cannot place or take a call, so the service offers what
 * it can — sending a call link the contact opens, and recording incoming calls
 * in the conversation.
 */
"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { startChatApp } = require("./helpers/chat-app");

async function setup(t, options) {
  const app = await startChatApp(options);
  t.after(app.close);
  const { principal, key } = app.principals.create({ name: "agente" });
  const conv = app.conversations.resolveConversation("whatsapp:+5490000000000");
  app.principals.grant(principal.id, conv.id);
  app.conversations.recordInbound({
    externalId: "in-1",
    address: conv.address,
    author: conv.address,
    text: "¿me llamás?",
    status: "received",
    at: new Date().toISOString(),
  });
  const other = app.conversations.resolveConversation("whatsapp:+5491111111111");
  return { app, key, conv, other };
}

describe("POST /conversations/:id/call-link", () => {
  test("sends a voice call link as a reply and returns it", async (t) => {
    const { app, key, conv } = await setup(t);
    const res = await app.call("POST", `/conversations/${conv.id}/call-link`, { key, body: {} });
    assert.equal(res.status, 202);
    assert.equal(res.body.link, "https://call.whatsapp.com/voice/TOKEN123");
    assert.equal(res.body.message.text, res.body.link);
    assert.equal(res.body.message.direction, "out");
    assert.ok(res.body.job_id, "returns the job id");
    await app.drained();

    assert.deepEqual(app.control.callLinks, ["audio"]);
    assert.deepEqual(app.sent[0].content, { text: "https://call.whatsapp.com/voice/TOKEN123" });
  });

  test("a video link, with a text before it", async (t) => {
    const { app, key, conv } = await setup(t);
    const res = await app.call("POST", `/conversations/${conv.id}/call-link`, {
      key,
      body: { type: "video", text: "Entrá cuando puedas" },
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.link, "https://call.whatsapp.com/video/TOKEN123");
    assert.equal(res.body.message.text, "Entrá cuando puedas\nhttps://call.whatsapp.com/video/TOKEN123");
    await app.drained();
    assert.deepEqual(app.control.callLinks, ["video"]);
  });

  test("an unknown type or a bad text is a 400, and nothing is created", async (t) => {
    const { app, key, conv } = await setup(t);
    for (const body of [{ type: "audio" }, { type: 1 }, { text: 5 }, { text: "x".repeat(4000) }]) {
      const res = await app.call("POST", `/conversations/${conv.id}/call-link`, { key, body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 30));
      assert.equal(res.body.error, "invalid_request");
    }
    assert.deepEqual(app.control.callLinks, []);
  });

  test("a conversation not granted is a 404", async (t) => {
    const { app, key, other } = await setup(t);
    const res = await app.call("POST", `/conversations/${other.id}/call-link`, { key, body: {} });
    assert.equal(res.status, 404);
    assert.deepEqual(app.control.callLinks, []);
  });

  test("concurrent requests cannot get past the rate limit while WhatsApp answers", async (t) => {
    const { app, key, conv } = await setup(t, { maxRepliesPerMinute: 2 });
    app.control.callLinkDelayMs = 50;
    const results = await Promise.all(
      [1, 2, 3].map(() => app.call("POST", `/conversations/${conv.id}/call-link`, { key, body: {} }))
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [202, 202, 429]);
    await app.drained();
    assert.equal(app.sent.length, 2);
  });

  test("when WhatsApp gives no link it is a 502 and nothing is queued", async (t) => {
    const { app, key, conv } = await setup(t);
    app.control.callLinkToken = undefined;
    const res = await app.call("POST", `/conversations/${conv.id}/call-link`, { key, body: {} });
    assert.equal(res.status, 502);
    assert.equal(res.body.error, "call_link_failed");
    await app.drained();
    assert.equal(app.sent.length, 0);
    const read = await app.call("GET", `/conversations/${conv.id}/messages?since=0`, { key });
    assert.equal(read.body.messages.length, 1, "no reply recorded");
  });
});

describe("incoming calls in the transcript", () => {
  test("a recorded call shows as a message with call.type, and counts as unread", async (t) => {
    const { app, key, conv } = await setup(t);
    app.conversations.recordInbound({
      externalId: "call-ABC",
      address: conv.address,
      author: conv.address,
      text: null,
      call: { type: "video" },
      status: "received",
      at: new Date().toISOString(),
    });
    const read = await app.call("GET", `/conversations/${conv.id}/messages?since=0`, { key });
    const [text, call] = read.body.messages;
    assert.equal("call" in text, false, "a plain message has no call field");
    assert.deepEqual(call.call, { type: "video" });
    assert.equal(call.text, null);
    const list = await app.call("GET", "/conversations", { key });
    assert.equal(list.body.conversations[0].unread, 2);
  });
});
