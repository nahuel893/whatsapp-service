"use strict";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createMediaStore } = require("../lib/media-store");

let dir;
let media;

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-media-")), "media");
  media = createMediaStore({ dir });
});

afterEach(() => {
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

test("save returns a new id and read gives the bytes back", () => {
  const id = media.save(Buffer.from("opus"));
  assert.match(id, /^med_[0-9a-f]{16}$/);
  assert.equal(media.read(id).toString(), "opus");
  assert.notEqual(media.save(Buffer.from("x")), id);
});

test("read returns null for an unknown or malformed id, never a path outside", () => {
  assert.equal(media.read("med_0000000000000000"), null);
  for (const bad of ["../chat.db", "med_../../x", "", null]) {
    assert.equal(media.read(bad), null, String(bad));
  }
});

test("sweep deletes every file not in the keep set, and leftovers of a crashed save", () => {
  const keep = media.save(Buffer.from("a"));
  const drop = media.save(Buffer.from("b"));
  fs.writeFileSync(path.join(dir, `${drop}.tmp-123`), "partial");

  assert.equal(media.sweep(new Set([keep])), 2);
  assert.equal(media.read(keep).toString(), "a");
  assert.equal(media.read(drop), null);
  assert.deepEqual(fs.readdirSync(dir), [keep]);
});
