import path from "node:path";
import {
  createReadStream,
  constants,
  mkdirSync,
  readdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { open, link, copyFile, unlink, stat, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";
import { id, safeName, fail, readJSON, saveJSON, DAY } from "./util.mjs";

const PREVIEW_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
};
const encodeName = (name) => encodeURIComponent(name).replace(/'/g, "%27");

// Streams a file, honouring a single byte range so media can seek.
async function serve(file, req, res, headers) {
  const { size } = await stat(file);
  let start = 0,
    end = size - 1,
    status = 200;
  if (req.headers.range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), end) : end;
    }
    if (!m || !Number.isSafeInteger(start) || start > end || start >= size) {
      res.writeHead(416, { "content-range": "bytes */" + size });
      res.end();
      return;
    }
    status = 206;
    res.setHeader("content-range", "bytes " + start + "-" + end + "/" + size);
  }
  res.writeHead(status, {
    "accept-ranges": "bytes",
    "content-length": Math.max(0, end - start + 1),
    "cache-control": "private, no-store",
    ...headers,
  });
  if (!size || req.method === "HEAD") return res.end();
  const stream = createReadStream(file, { start, end });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

const validDigest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// Files sent together: the same check as lib/batches.ts validBatch.
export const MAX_BATCH = 1000;
export function validBatch(b) {
  if (!b || typeof b !== "object") return null;
  const { id, count, bytes } = b;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
    !Number.isSafeInteger(count) ||
    count < 2 ||
    count > MAX_BATCH ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    return null;
  return { id, count, bytes };
}
// Transfers still waiting for a decision or moving.
const LIVE = ["offered", "active", "paused"];

export class Inbox {
  constructor(root, destination, maxSize, windowSize, changed, uploadIdleMs = 30_000) {
    this.root = root;
    this.destination = destination;
    this.maxSize = maxSize;
    this.windowSize = windowSize;
    this.uploadIdleMs = uploadIdleMs;
    this.changed = changed;
    this.items = new Map();
    this.locks = new Map();
    this.uploads = new Map();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(root).filter((n) =>
      /^[a-f0-9]{32}\.json$/.test(n),
    )) {
      const t = readJSON(path.join(root, name));
      this.items.set(t.id, t);
    }
    this.prune();
  }
  record(t) {
    t.revision = (t.revision || 0) + 1;
    t.updated = Date.now();
    saveJSON(path.join(this.root, t.id + ".json"), t);
    this.items.set(t.id, t);
    this.changed(t);
  }
  view(t) {
    const { partial, location, target, committing, batchAccepted, ...visible } = t;
    return visible;
  }
  list(device) {
    return [...this.items.values()]
      .filter((t) => t.sender === device || t.recipient === device)
      .map((t) => this.view(t))
      .sort((a, b) => b.created - a.created);
  }
  get(key, device) {
    const t = this.items.get(key);
    if (!t || (device !== t.sender && device !== t.recipient))
      fail(404, "Transfer not found.");
    return t;
  }
  async locked(key, action) {
    if (this.locks.has(key)) fail(409, "Transfer is busy. Retry shortly.");
    let release;
    this.locks.set(
      key,
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    try {
      return await action();
    } finally {
      this.locks.delete(key);
      release();
    }
  }
  async offer(sender, recipient, data) {
    if (sender === recipient) fail(400, "Choose another device.");
    const { size, type = "", expected } = data;
    if (expected !== null && !validDigest(expected))
      fail(400, "Invalid source checksum.");
    const batch = data.batch == null ? null : validBatch(data.batch);
    if (data.batch != null && !batch) fail(400, "Invalid batch.");
    if (!Number.isSafeInteger(size) || size < 0 || size > this.maxSize)
      fail(400, "Unsupported file size.");
    if (
      typeof type !== "string" ||
      type.length > 127 ||
      (type && !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(type))
    )
      fail(400, "Invalid media type.");
    if (
      [...this.items.values()].filter(
        (t) =>
          t.sender === sender &&
          LIVE.includes(t.state),
      ).length >= 500
    )
      fail(429, "Transfer queue is full.");
    const t = {
      id: id(),
      name: safeName(data.name),
      type,
      size,
      expected,
      sender,
      recipient,
      state: "offered",
      offset: 0,
      created: Date.now(),
      updated: Date.now(),
      sha256: null,
      ...(batch ? { batch } : {}),
    };
    this.record(t);
    // A file of a batch the recipient accepted as a whole starts at once. If it cannot (no disk
    // space), it waits for the recipient like any other request.
    if (
      batch &&
      [...this.items.values()].some(
        (x) =>
          x.batchAccepted &&
          x.batch?.id === batch.id &&
          x.sender === sender &&
          x.recipient === recipient,
      )
    ) {
      t.batchAccepted = true;
      try {
        return await this.action(t, recipient, "accept");
      } catch {}
    }
    return this.view(t);
  }
  // Accepts, or declines and cancels, the files of a batch in one go.
  batchFiles(actor, id) {
    return [...this.items.values()].filter(
      (t) => t.batch?.id === id && (t.sender === actor || t.recipient === actor),
    );
  }
  async batch(actor, id, op) {
    const items = this.batchFiles(actor, id);
    if (!items.length) fail(404, "Transfer not found.");
    if (op === "accept") {
      const mine = () =>
        [...this.items.values()].filter((t) => t.batch?.id === id && t.recipient === actor);
      if (!mine().length) fail(403, "Receiver access required.");
      const disk = await statfs(actor === "host" ? this.destination : this.root);
      const need = mine()
        .filter((t) => t.state === "offered")
        .reduce((n, t) => n + t.size, 0);
      if (disk.bavail * disk.bsize < need) fail(507, "Not enough disk space.");
      // Look again after the disk check: files offered meanwhile are part of the answer too.
      const now = mine();
      for (const t of now) t.batchAccepted = true;
      const waiting = now.filter((t) => t.state === "offered");
      if (!waiting.length) this.record(now[0]);
      for (const t of waiting)
        try {
          await this.action(t, actor, "accept");
        } catch (e) {
          // A file of the batch offered meanwhile may have started by itself already.
          if (t.state === "offered") throw e;
        }
      items.splice(0, items.length, ...this.batchFiles(actor, id));
    } else if (op === "cancel") {
      // Clear the answer first, so a file offered during the loop below waits to be asked.
      const accepted = items.filter((t) => t.batchAccepted);
      for (const t of items) delete t.batchAccepted;
      for (const t of items) {
        if (LIVE.includes(t.state)) await this.action(t, actor, "cancel");
        else if (accepted.includes(t)) this.record(t);
      }
    } else fail(400, "Unknown action.");
    return items.map((t) => this.view(t));
  }
  async action(t, actor, op) {
    if (op === "pause" || op === "cancel") this.uploads.get(t.id)?.();
    if (this.locks.has(t.id)) await this.locks.get(t.id);
    return this.locked(t.id, async () => {
      if ((op === "pause" && t.state === "paused") ||
          (op === "resume" && t.state === "active") ||
          (op === "cancel" && t.state === "cancelled"))
        return this.view(t);
      if (op === "accept" && actor === t.recipient && t.state === "offered") {
        const startedAt = Date.now();
        const folder = t.recipient === "host" ? this.destination : this.root;
        const disk = await statfs(folder);
        if (disk.bavail * disk.bsize < t.size)
          fail(507, "Not enough disk space.");
        t.partial = path.join(folder, ".velora-" + t.id + ".part");
        t.location = folder;
        const file = await open(t.partial, "wx", 0o600);
        await file.close();
        t.startedAt = startedAt;
        t.state = "active";
      } else if (op === "pause" && t.state === "active") {
        t.state = "paused";
      } else if (op === "resume" && t.state === "paused") {
        t.state = "active";
      } else if (
        op === "cancel" &&
        ["offered", "paused", "active", "ready"].includes(t.state)
      ) {
        if (t.partial)
          await unlink(t.partial).catch((e) => {
            if (e.code !== "ENOENT") throw e;
          });
        t.state = "cancelled";
      } else fail(409, "This action is unavailable.");
      this.record(t);
      return this.view(t);
    });
  }
  async chunk(t, actor, offset, length, body, digest) {
    return this.locked(t.id, async () => {
      if (actor !== t.sender) fail(403, "Sender access required.");
      if (t.state !== "active" || offset !== t.offset)
        fail(409, "Refresh the saved offset to continue.");
      if (digest !== undefined) {
        if (!validDigest(digest)) fail(400, "Invalid source checksum.");
        if (t.expected !== null && digest !== t.expected)
          fail(422, "Choose the same original file to resume.");
      }
      if (
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > this.windowSize ||
        offset + length > t.size
      )
        fail(400, "Invalid chunk length.");
      // A stalled HTTP body must release the file lock on a control request or idle timeout.
      let stopped = false;
      const interrupt = () => {
        stopped = true;
        body.destroy?.();
      };
      this.uploads.set(t.id, interrupt);
      const idle = setTimeout(interrupt, this.uploadIdleMs);
      let f;
      let written = 0;
      try {
        f = await open(t.partial, "r+");
        for await (const part of body) {
          idle.refresh();
          if (stopped) fail(409, "Upload interrupted. Resume from the saved offset.");
          if (written + part.length > length)
            fail(400, "Chunk exceeds declared length.");
          let used = 0;
          while (used < part.length) {
            const { bytesWritten } = await f.write(
              part,
              used,
              part.length - used,
              offset + written,
            );
            if (!bytesWritten) throw Error("Empty write");
            written += bytesWritten;
            used += bytesWritten;
          }
        }
        if (stopped) fail(409, "Upload interrupted. Resume from the saved offset.");
        if (written !== length) fail(400, "Incomplete chunk.");
        clearTimeout(idle);
        this.uploads.delete(t.id);
        await f.truncate(offset + length);
        await f.datasync();
      } catch (e) {
        await f?.truncate(offset);
        if (stopped) fail(409, "Upload interrupted. Resume from the saved offset.");
        throw e;
      } finally {
        clearTimeout(idle);
        this.uploads.delete(t.id);
        await f?.close();
      }
      t.offset += written;
      const previousDigest = t.expected;
      if (digest !== undefined) t.expected = digest;
      try {
        this.record(t);
      } catch (e) {
        t.offset = offset;
        t.expected = previousDigest;
        throw e;
      }
      return { offset: t.offset };
    });
  }
  async finish(t, actor, expected) {
    return this.locked(t.id, async () => {
      if (actor !== t.sender) fail(403, "Sender access required.");
      if (!validDigest(expected)) fail(400, "Missing or invalid source checksum.");
      if (t.sha256 === expected && ["ready", "verified"].includes(t.state))
        return this.view(t);
      if (
        t.state !== "active" ||
        t.offset !== t.size
      )
        fail(409, "Transfer is incomplete.");
      if (t.expected !== null && expected !== t.expected)
        fail(422, "Choose the same original file to resume.");
      const digest = createHash("sha256");
      for await (const block of createReadStream(t.partial))
        digest.update(block);
      if (digest.digest("hex") !== expected) {
        t.state = "failed";
        await unlink(t.partial);
        this.record(t);
        fail(422, "Checksum mismatch. Send the original again.");
      }
      t.expected = t.sha256 = expected;
      if (t.recipient === "host") {
        const ext = path.extname(t.name);
        const stem = t.name.slice(0, t.name.length - ext.length);
        let candidate = t.committing;
        if (candidate && existsSync(candidate)) {
          const sourceStat = await stat(t.partial),
            destStat = await stat(candidate);
          let matches =
            sourceStat.ino !== 0 &&
            sourceStat.ino === destStat.ino &&
            sourceStat.dev === destStat.dev;
          if (!matches && destStat.isFile() && destStat.size === t.size) {
            const d = createHash("sha256");
            for await (const block of createReadStream(candidate))
              d.update(block);
            matches = d.digest("hex") === expected;
          }
          if (matches) t.target = candidate;
        }
        for (let n = 0; !t.target; n++) {
          candidate = path.join(
            t.location,
            n ? stem + " (" + n + ")" + ext : t.name,
          );
          if (existsSync(candidate)) continue;
          t.committing = candidate;
          this.record(t);
          try {
            await link(t.partial, candidate);
          } catch (e) {
            if (e.code === "EEXIST") continue;
            if (
              !["EPERM", "EOPNOTSUPP", "ENOTSUP", "EXDEV", "ENOSYS"].includes(
                e.code,
              )
            )
              throw e;
            try {
              await copyFile(t.partial, candidate, constants.COPYFILE_EXCL);
            } catch (copyError) {
              if (copyError.code === "EEXIST") continue;
              throw copyError;
            }
          }
          t.target = candidate;
        }
        t.savedName = path.basename(t.target);
        delete t.committing;
        t.state = "verified";
        t.completedAt = Date.now();
      } else t.state = "ready";
      this.record(t);
      if (t.state === "verified") await unlink(t.partial).catch(() => {});
      return this.view(t);
    });
  }
  async verify(t, actor, digest) {
    if (actor !== t.recipient || t.state !== "ready")
      fail(403, "Receiver verification required.");
    if (t.sha256 !== digest)
      fail(422, "The selected file has a different checksum.");
    t.state = "verified";
    t.completedAt = Date.now();
    this.record(t);
    await unlink(t.partial).catch(() => {});
    return this.view(t);
  }
  async download(t, actor, req, res) {
    if (actor !== t.recipient || t.state !== "ready")
      fail(403, "Download is unavailable.");
    await serve(t.partial, req, res, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename*=UTF-8''" + encodeName(t.name),
      etag: '"' + t.sha256 + '"',
    });
  }
  // The file a device may look at inside the app: a phone's copy waiting on the laptop, or a
  // file the laptop itself received and saved.
  previewFile(t, actor) {
    if (actor === t.recipient && t.state === "ready") return t.partial;
    if (actor === "host" && t.recipient === "host" && t.state === "verified" && t.target && existsSync(t.target))
      return t.target;
    return null;
  }
  async preview(t, actor, req, res) {
    const file = this.previewFile(t, actor);
    if (!file) fail(403, "Preview is unavailable.");
    await serve(file, req, res, {
      // Only media and PDF get their own type; anything else (HTML too) stays plain bytes.
      "content-type": PREVIEW_TYPES[path.extname(t.name).slice(1).toLowerCase()] || "application/octet-stream",
      "content-disposition": "inline; filename*=UTF-8''" + encodeName(t.name),
      // Opened directly, a preview can show itself but run nothing.
      "content-security-policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    });
  }
  prune() {
    for (const [key, t] of this.items) {
      if (
        this.locks.has(key) ||
        Date.now() - t.updated < (t.state === "verified" ? 7 : 1) * DAY
      )
        continue;
      if (t.partial && existsSync(t.partial))
        rmSync(t.partial, { force: true });
      rmSync(path.join(this.root, key + ".json"), { force: true });
      this.items.delete(key);
    }
  }
}
