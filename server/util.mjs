import { randomBytes, createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import path from "node:path";
import QRCode from "qrcode-terminal/vendor/QRCode/index.js";
import levels from "qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js";

export const GiB = 1024 ** 3;
export const DAY = 86_400_000;
export const secret = () => randomBytes(32).toString("base64url");
export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const id = () => randomBytes(16).toString("hex");
export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}
export function limit(value, fallback, min, max) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw Error("Invalid numeric configuration: " + value);
  return number;
}
export function safeName(name) {
  if (typeof name !== "string" || !name || name.length > 1024)
    fail(400, "Invalid filename.");
  let base =
    name
      .split(/[\\/]/)
      .pop()
      .normalize("NFC")
      .replace(/[<>:"|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, "_")
      .replace(/^[. ]+|[. ]+$/g, "") || "download";
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(base))
    base = "_" + base;
  let result = "";
  for (const ch of base) {
    if (Buffer.byteLength(result + ch) > 180) break;
    result += ch;
  }
  return result.replace(/[. ]+$/g, "") || "download";
}
// `read` is injectable for tests. Android 11 and later can refuse to list networks
// ("uv_interface_addresses returned Unknown system error 13"); then there is simply no address to offer.
export function interfaces(read = networkInterfaces) {
  let all;
  try {
    all = read();
  } catch {
    return [];
  }
  return Object.entries(all).flatMap(([label, entries]) =>
    (entries || [])
      .filter(
        (i) =>
          !i.internal &&
          i.family === "IPv4" &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(
            i.address,
          ),
      )
      .map((i) => ({ label, address: i.address })),
  );
}
export function saveJSON(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Sync before the rename, so a crash never leaves a half-written file under the real name.
  // The `flush` option of writeFileSync does this on Node 20.10+, but Node 18 ignores it.
  const fd = openSync(file + ".new", "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(file + ".new", file);
}
export function readJSON(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}
export function qrSvg(value) {
  const qr = new QRCode(-1, levels.M);
  qr.addData(value);
  qr.make();
  const count = qr.getModuleCount(),
    cells = [];
  for (let y = 0; y < count; y++)
    for (let x = 0; x < count; x++)
      if (qr.isDark(y, x))
        cells.push("M" + (x + 4) + " " + (y + 4) + "h1v1h-1z");
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    (count + 8) +
    " " +
    (count + 8) +
    '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path fill="#19172e" d="' +
    cells.join("") +
    '"/></svg>'
  );
}
export async function jsonBody(req, limit = 16384) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || ""))
    fail(415, "Expected JSON.");
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > limit) fail(413, "Request is too large.");
    parts.push(part);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString());
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {}
  fail(400, "Invalid request.");
}
export function json(res, body, status = 200) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}
export function errorResponse(res, e) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const diskFull = e.code === "ENOSPC" || e.code === "EDQUOT";
  if (!e.status && !diskFull)
    console.error("Request error:", e.code || e.name, e.message);
  json(
    res,
    {
      error: diskFull
        ? "The receiving disk is full. Free space and resume."
        : e.status
          ? e.message
          : "The operation failed on the host.",
    },
    diskFull ? 507 : e.status || 500,
  );
}
