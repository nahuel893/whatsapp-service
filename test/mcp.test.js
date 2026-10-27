/*
 * MCP server — the agent-facing adapter. It is a plain consumer of the public
 * HTTP API, so these tests run it against the real chat stack.
 */
"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { startChatApp } = require("./helpers/chat-app");
const { createMcpServer } = require("../packages/mcp/server");

async function setup(t, options) {
  const app = await startChatApp(options);
  t.after(app.close);
  const { key } = app.principals.create({ name: "bot", scope: "agent" });
  const conv = app.conversations.resolveConversation("whatsapp:+5491111111111");
  for (const [i, text] of ["Hola", "¿tienen stock del modelo X?"].entries()) {
    app.conversations.recordInbound({
      externalId: `in-${i}`,
      address: conv.address,
      author: conv.address,
      text,
      status: "received",
      at: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
    });
  }
  const server = createMcpServer({ baseUrl: app.base, apiKey: key });
  let id = 0;
  const rpc = (method, params) => server.handle({ jsonrpc: "2.0", id: ++id, method, params });
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  return { app, conv, server, rpc, call, key };
}

const text = (result) => result.content.map((c) => c.text).join("\n");

describe("protocol", () => {
  test("initialize advertises tools and echoes a supported protocol version", async (t) => {
    const { rpc } = await setup(t);
    const res = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
    assert.equal(res.jsonrpc, "2.0");
    assert.equal(res.result.protocolVersion, "2025-06-18");
    assert.deepEqual(res.result.capabilities, { tools: {} });
    assert.equal(res.result.serverInfo.name, "whatsapp-service");
  });

  test("an unknown protocol version gets the latest supported one", async (t) => {
    const { rpc } = await setup(t);
    const res = await rpc("initialize", { protocolVersion: "1999-01-01", capabilities: {} });
    assert.match(res.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
    assert.notEqual(res.result.protocolVersion, "1999-01-01");
  });

  test("notifications get no response; ping answers; unknown methods are -32601", async (t) => {
    const { server, rpc } = await setup(t);
    assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    assert.deepEqual((await rpc("ping")).result, {});
    assert.equal((await rpc("resources/list")).error.code, -32601);
  });

  test("tools/list describes every tool with a JSON schema", async (t) => {
    const { rpc } = await setup(t);
    const { tools } = (await rpc("tools/list")).result;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "download_media",
      "get_transcript",
      "list_inbox",
      "mark_read",
      "read_new_messages",
      "reply",
      "send_call_link",
      "send_file",
    ]);
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string");
      assert.equal(tool.inputSchema.type, "object");
    }
  });
});

describe("tools", () => {
  test("list_inbox shows conversations waiting for an answer", async (t) => {
    const { call, conv } = await setup(t);
    const inbox = JSON.parse(text(await call("list_inbox")));
    assert.deepEqual(inbox, [
      { conversation_id: conv.id, contact: "+5491111111111", unread: 2, last_message_at: "2026-01-01T12:01:00.000Z" },
    ]);
  });

  test("read_new_messages returns compact messages and can mark them read", async (t) => {
    const { call, conv } = await setup(t);
    const first = JSON.parse(text(await call("read_new_messages", { conversation_id: conv.id, mark_read: true })));
    assert.deepEqual(first.messages, [
      { seq: 1, from: "customer", text: "Hola", at: "2026-01-01T12:00:00.000Z" },
      { seq: 2, from: "customer", text: "¿tienen stock del modelo X?", at: "2026-01-01T12:01:00.000Z" },
    ]);
    assert.equal(first.gap, undefined);

    const again = JSON.parse(text(await call("read_new_messages", { conversation_id: conv.id })));
    assert.deepEqual(again.messages, [], "marked read, nothing new");
    assert.deepEqual(JSON.parse(text(await call("list_inbox"))), [], "the inbox is empty");
  });

  test("reply sends through the conversation lane and appears in the transcript", async (t) => {
    const { app, call, conv } = await setup(t);
    const res = await call("reply", { conversation_id: conv.id, text: "Sí, hay 5." });
    assert.equal(res.isError, undefined);
    await app.drained();
    assert.deepEqual(app.sent, [{ jid: "5491111111111@s.whatsapp.net", content: { text: "Sí, hay 5." } }]);

    const transcript = JSON.parse(text(await call("get_transcript", { conversation_id: conv.id, last: 2 })));
    assert.deepEqual(
      transcript.messages.map((m) => [m.seq, m.from, m.text]),
      [[2, "customer", "¿tienen stock del modelo X?"], [3, "you", "Sí, hay 5."]]
    );
  });

  test("mark_read moves the marker", async (t) => {
    const { call, conv } = await setup(t);
    await call("mark_read", { conversation_id: conv.id, seq: 1 });
    const page = JSON.parse(text(await call("read_new_messages", { conversation_id: conv.id })));
    assert.deepEqual(page.messages.map((m) => m.seq), [2]);
  });

  test("a rate limit comes back as an error the agent can act on", async (t) => {
    const { call, conv } = await setup(t, { maxRepliesPerMinute: 1 });
    await call("reply", { conversation_id: conv.id, text: "uno" });
    const limited = await call("reply", { conversation_id: conv.id, text: "dos" });
    assert.equal(limited.isError, true);
    assert.match(text(limited), /esperá \d+ s/i);
  });

  test("an unknown conversation and bad arguments are tool errors, not crashes", async (t) => {
    const { call } = await setup(t);
    const missing = await call("read_new_messages", { conversation_id: "conv_0000000000000000" });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /no existe o no tenés acceso/);

    const bad = await call("reply", { text: "sin conversación" });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /conversation_id/);
  });

  test("an unknown tool is an error result", async (t) => {
    const { call } = await setup(t);
    const res = await call("send_spam");
    assert.equal(res.isError, true);
  });
});

test("runs over stdio: one JSON-RPC message per line", async (t) => {
  const { app, key } = await setup(t);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "packages", "mcp", "index.js")], {
    env: { PATH: process.env.PATH, WA_SERVICE_URL: app.base, WA_SERVICE_API_KEY: key },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  const lines = [];
  child.stdout.setEncoding("utf8");
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) !== -1) {
      lines.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const waitFor = async (n) => {
    for (let i = 0; i < 400 && lines.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write("{ not json\n");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_inbox", arguments: {} } })}\n`);
  await waitFor(3);

  // JSON-RPC responses may arrive in any order; clients correlate by id.
  assert.equal(lines.length, 3, "the notification gets no response");
  const byId = (id) => lines.find((l) => l.id === id);
  assert.equal(byId(1).result.serverInfo.name, "whatsapp-service");
  assert.equal(byId(null).error.code, -32700, "a malformed line is a parse error, and the server keeps going");
  assert.equal(JSON.parse(byId(2).result.content[0].text).length, 1);
});

test("refuses to start without an API key", async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "packages", "mcp", "index.js")], {
    env: { PATH: process.env.PATH, WA_SERVICE_URL: "http://127.0.0.1:1" },
  });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /WA_SERVICE_API_KEY/);
});

describe("send_file", () => {
  const fs = require("node:fs");
  const os = require("node:os");

  async function setupFiles(t, { allowed = true } = {}) {
    const ctx = await setup(t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-mcp-files-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "wa-mcp-outside-"));
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(dir, "catalogo.pdf"), "%PDF-catalogo");
    fs.writeFileSync(path.join(dir, "foto.png"), "png");
    fs.writeFileSync(path.join(dir, "anim.mp4"), "mp4");
    fs.writeFileSync(path.join(dir, "nota.ogg"), "opus");
    fs.writeFileSync(path.join(dir, "tema.mp3"), "mp3");
    fs.writeFileSync(path.join(outside, "secreto.txt"), "no");
    fs.symlinkSync(path.join(outside, "secreto.txt"), path.join(dir, "atajo.txt"));
    const server = createMcpServer({ baseUrl: ctx.app.base, apiKey: ctx.key, filesDir: allowed ? dir : undefined });
    const call = async (name, args) =>
      (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
    return { ...ctx, call, dir, outside };
  }

  test("sends a file from the allowed directory, as image or document by type", async (t) => {
    const { app, call, conv } = await setupFiles(t);
    const doc = await call("send_file", { conversation_id: conv.id, path: "catalogo.pdf", caption: "el catálogo" });
    assert.equal(doc.isError, undefined, text(doc));
    const img = await call("send_file", { conversation_id: conv.id, path: "foto.png" });
    assert.equal(img.isError, undefined, text(img));
    await app.drained();

    assert.equal(app.sent[0].content.fileName, "catalogo.pdf");
    assert.equal(app.sent[0].content.caption, "el catálogo");
    assert.equal(Buffer.from(app.sent[1].content.image).toString(), "png");
  });

  test("sends an mp4 as a video, or as an animated gif with gif_playback", async (t) => {
    const { app, call, conv } = await setupFiles(t);
    const video = await call("send_file", { conversation_id: conv.id, path: "anim.mp4" });
    assert.equal(video.isError, undefined, text(video));
    assert.match(text(video), /"video"/);
    const gif = await call("send_file", { conversation_id: conv.id, path: "anim.mp4", gif_playback: true });
    assert.equal(gif.isError, undefined, text(gif));
    assert.match(text(gif), /"gif"/);
    await app.drained();

    assert.equal(app.sent[0].content.gifPlayback, undefined);
    assert.equal(app.sent[1].content.gifPlayback, true);
    assert.equal(app.sent[1].content.mimetype, "video/mp4");
  });

  test("sends an ogg as a voice note and an mp3 as an audio file", async (t) => {
    const { app, call, conv } = await setupFiles(t);
    const voice = await call("send_file", { conversation_id: conv.id, path: "nota.ogg" });
    assert.equal(voice.isError, undefined, text(voice));
    assert.match(text(voice), /"voice"/);
    const audio = await call("send_file", { conversation_id: conv.id, path: "tema.mp3" });
    assert.match(text(audio), /"audio"/);
    await app.drained();

    assert.equal(app.sent[0].content.ptt, true);
    assert.equal(app.sent[1].content.mimetype, "audio/mpeg");
  });

  test("gif_playback on a file that is not an mp4 is an actionable error", async (t) => {
    const { app, call, conv } = await setupFiles(t);
    const res = await call("send_file", { conversation_id: conv.id, path: "foto.png", gif_playback: true });
    assert.equal(res.isError, true);
    assert.match(text(res), /mp4/);
    await app.drained();
    assert.equal(app.sent.length, 0);
  });

  test("refuses paths outside the allowed directory, including through symlinks", async (t) => {
    const { call, conv, outside } = await setupFiles(t);
    for (const p of ["../x", path.join(outside, "secreto.txt"), "atajo.txt", "/etc/hostname"]) {
      const res = await call("send_file", { conversation_id: conv.id, path: p });
      assert.equal(res.isError, true, p);
      assert.match(text(res), /fuera del directorio permitido|no existe/, p);
    }
  });

  test("is unavailable when no directory is configured", async (t) => {
    const { call, conv } = await setupFiles(t, { allowed: false });
    const res = await call("send_file", { conversation_id: conv.id, path: "catalogo.pdf" });
    assert.equal(res.isError, true);
    assert.match(text(res), /WA_MCP_FILES_DIR/);
  });

  test("messages with a file show it in compact form", async (t) => {
    const { call, conv } = await setupFiles(t);
    await call("send_file", { conversation_id: conv.id, path: "catalogo.pdf" });
    const transcript = JSON.parse(text(await call("get_transcript", { conversation_id: conv.id, last: 1 })));
    assert.deepEqual(transcript.messages[0].file, { type: "document", name: "catalogo.pdf" });
  });
});

describe("download_media", () => {
  async function setupVoice(t, { downloaded = true } = {}) {
    const ctx = await setup(t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-mcp-dl-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { message } = ctx.app.conversations.recordInbound({
      externalId: "voice-1",
      address: ctx.conv.address,
      author: ctx.conv.address,
      text: null,
      media: { type: "voice", name: null, mimetype: "audio/ogg; codecs=opus", size: 4 },
      status: "received",
      at: new Date().toISOString(),
    });
    if (downloaded) ctx.app.conversations.attachMedia(message.id, ctx.app.media.save(Buffer.from("opus")));
    const server = createMcpServer({ baseUrl: ctx.app.base, apiKey: ctx.key, downloadDir: dir });
    const call = async (name, args) =>
      (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
    return { ...ctx, call, dir, message };
  }

  test("saves a received attachment to the download directory and says where", async (t) => {
    const { call, conv, dir, message } = await setupVoice(t);
    const res = await call("download_media", { conversation_id: conv.id, seq: message.seq });
    assert.equal(res.isError, undefined, text(res));
    const out = JSON.parse(text(res));
    assert.equal(path.dirname(out.path), fs.realpathSync(dir));
    assert.equal(path.extname(out.path), ".ogg");
    assert.equal(fs.readFileSync(out.path, "utf8"), "opus");
    assert.deepEqual({ ...out, path: undefined }, { path: undefined, type: "voice", mimetype: "audio/ogg; codecs=opus", size: 4 });
  });

  test("without a configured directory it writes to a private one of its own", async (t) => {
    const { app, key, conv, message } = await setupVoice(t);
    const server = createMcpServer({ baseUrl: app.base, apiKey: key });
    const res = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "download_media", arguments: { conversation_id: conv.id, seq: message.seq } },
    });
    const out = JSON.parse(text(res.result));
    const dir = path.dirname(out.path);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())));
    assert.notEqual(path.basename(dir), "whatsapp-mcp-media", "not a fixed, guessable name");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  });

  test("a symlink planted at the target name is replaced, not followed", async (t) => {
    const { call, conv, dir, message } = await setupVoice(t);
    const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-victim-")), "victim");
    t.after(() => fs.rmSync(path.dirname(victim), { recursive: true, force: true }));
    fs.writeFileSync(victim, "intacto");
    fs.symlinkSync(victim, path.join(dir, `${conv.id}-${message.seq}.ogg`));

    const res = await call("download_media", { conversation_id: conv.id, seq: message.seq });
    assert.equal(res.isError, undefined, text(res));
    assert.equal(fs.readFileSync(victim, "utf8"), "intacto");
    assert.equal(fs.lstatSync(JSON.parse(text(res)).path).isSymbolicLink(), false);
  });

  test("an attachment that was not downloaded is an actionable error", async (t) => {
    const { call, conv, message } = await setupVoice(t, { downloaded: false });
    const res = await call("download_media", { conversation_id: conv.id, seq: message.seq });
    assert.equal(res.isError, true);
    assert.match(text(res), /INBOUND_MEDIA_TYPES/);
  });

  test("a seq without an attachment is an error", async (t) => {
    const { call, conv } = await setupVoice(t);
    const res = await call("download_media", { conversation_id: conv.id, seq: 1 });
    assert.equal(res.isError, true);
    assert.match(text(res), /adjunto/);
  });

  test("the transcript tells whether a received file can be downloaded", async (t) => {
    const { call, conv } = await setupVoice(t);
    const transcript = JSON.parse(text(await call("get_transcript", { conversation_id: conv.id, last: 1 })));
    assert.deepEqual(transcript.messages[0].file, { type: "voice", name: null, downloadable: true });
  });
});

describe("calls", () => {
  test("send_call_link sends a voice or video link and returns it", async (t) => {
    const { app, call, conv } = await setup(t);
    const voice = await call("send_call_link", { conversation_id: conv.id });
    assert.equal(voice.isError, undefined, text(voice));
    assert.equal(JSON.parse(text(voice)).link, "https://call.whatsapp.com/voice/TOKEN123");
    const video = await call("send_call_link", { conversation_id: conv.id, video: true, text: "Te espero" });
    assert.equal(JSON.parse(text(video)).link, "https://call.whatsapp.com/video/TOKEN123");
    await app.drained();
    assert.equal(app.sent[1].content.text, "Te espero\nhttps://call.whatsapp.com/video/TOKEN123");
  });

  test("an incoming call shows in compact form", async (t) => {
    const { app, call, conv } = await setup(t);
    app.conversations.recordInbound({
      externalId: "call-1",
      address: conv.address,
      author: conv.address,
      text: null,
      call: { type: "voice" },
      status: "received",
      at: new Date().toISOString(),
    });
    const transcript = JSON.parse(text(await call("get_transcript", { conversation_id: conv.id, last: 1 })));
    assert.equal(transcript.messages[0].call, "voice");
  });
});
