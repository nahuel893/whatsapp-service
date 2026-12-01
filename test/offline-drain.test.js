"use strict";

const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { installOfflineDrain } = require("../lib/offline-drain");

const silent = { warn() {}, info() {}, debug() {} };

/** A socket double: the ws emits Baileys' "frame" and "CB:…" events. */
function fakeSock() {
  const ws = new EventEmitter();
  const sock = {
    ws,
    sent: [],
    acked: [],
    async sendNode(node) {
      sock.sent.push(node);
    },
    async sendMessageAck(node) {
      sock.acked.push(node);
    },
  };
  return sock;
}

/** Delivers a stanza the way Baileys' onMessageReceived does. */
function receive(sock, node) {
  sock.ws.emit("frame", node);
  const child = Array.isArray(node.content) ? node.content[0]?.tag : "";
  sock.ws.emit(`CB:${node.tag},,${child}`, node);
  sock.ws.emit(`CB:${node.tag}`, node);
}

const preview = { tag: "ib", attrs: {}, content: [{ tag: "offline_preview", attrs: { count: "531" } }] };
const offlineDone = { tag: "ib", attrs: {}, content: [{ tag: "offline", attrs: { count: "531" } }] };
const offlineStatus = (i) => ({
  tag: "status",
  attrs: { id: `st${i}`, from: "status@broadcast", type: "text", offline: "7" },
  content: [{ tag: "enc", attrs: {} }],
});
const batchRequests = (sock) =>
  sock.sent.filter((n) => n.tag === "ib" && n.content?.[0]?.tag === "offline_batch");

let sock;
let drain;

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  sock = fakeSock();
  drain = installOfflineDrain(sock, { logger: silent, batchSize: 3, idleMs: 10_000 });
});

afterEach(() => {
  drain.stop();
  mock.timers.reset();
});

test("acks every incoming <status> stanza", async () => {
  receive(sock, offlineStatus(1));
  await Promise.resolve();
  assert.deepEqual(sock.acked.map((n) => n.attrs.id), ["st1"]);
});

test("requests the next offline batch once a full batch has arrived", () => {
  receive(sock, preview);
  for (let i = 0; i < 3; i++) receive(sock, offlineStatus(i));
  const requests = batchRequests(sock);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].content[0].attrs, { count: "3" });
});

test("asks again when the server goes quiet before <ib><offline>", () => {
  receive(sock, preview);
  receive(sock, offlineStatus(1));
  mock.timers.tick(10_000);
  assert.equal(batchRequests(sock).length, 1);
});

test("stops asking once <ib><offline> arrives", () => {
  receive(sock, preview);
  receive(sock, offlineDone);
  for (let i = 0; i < 3; i++) receive(sock, offlineStatus(i));
  mock.timers.tick(60_000);
  assert.equal(batchRequests(sock).length, 0);
});

test("does nothing without an offline preview", () => {
  for (let i = 0; i < 3; i++) receive(sock, offlineStatus(i));
  mock.timers.tick(60_000);
  assert.equal(batchRequests(sock).length, 0);
});

test("stop() cancels a pending request", () => {
  receive(sock, preview);
  drain.stop();
  mock.timers.tick(60_000);
  assert.equal(batchRequests(sock).length, 0);
});

test("a failed ack is logged, not thrown", async () => {
  sock.sendMessageAck = async () => {
    throw new Error("Connection Closed");
  };
  receive(sock, offlineStatus(1));
  await new Promise((resolve) => setImmediate(resolve));
});
