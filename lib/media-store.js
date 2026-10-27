/**
 * Media store — the bytes of downloaded inbound attachments, one file each.
 *
 * chat.db keeps only the metadata and the id (messages.media_id); the file
 * lives here under that id. A file is written to a temporary name and renamed,
 * so a crash or a full disk never leaves a half-written attachment behind a
 * valid id. Files no message points to any more (retention purged the
 * message) are removed by sweep().
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ID_PATTERN = /^med_[0-9a-f]{16}$/;

/**
 * @param {object} options
 * @param {string} options.dir — directory of the files; created if missing
 */
function createMediaStore({ dir }) {
  fs.mkdirSync(dir, { recursive: true });

  function fileOf(id) {
    return typeof id === "string" && ID_PATTERN.test(id) ? path.join(dir, id) : null;
  }

  /** Stores the bytes and returns their new id. */
  function save(buffer) {
    const id = `med_${crypto.randomBytes(8).toString("hex")}`;
    const file = path.join(dir, id);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, file);
    return id;
  }

  /** The bytes of `id`, or null when unknown. */
  function read(id) {
    const file = fileOf(id);
    if (!file) return null;
    try {
      return fs.readFileSync(file);
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  /** Deletes every file whose id is not in `keep`. Returns how many. */
  function sweep(keep) {
    let deleted = 0;
    for (const name of fs.readdirSync(dir)) {
      if (keep.has(name)) continue;
      fs.rmSync(path.join(dir, name), { force: true });
      deleted++;
    }
    return deleted;
  }

  return { save, read, sweep };
}

module.exports = { createMediaStore };
