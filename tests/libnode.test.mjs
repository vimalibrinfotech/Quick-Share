import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { fetchLibnode } from "../scripts/fetch-libnode.mjs";

const bytes = (text) => new TextEncoder().encode(text);
const sha = (data) => createHash("sha256").update(data).digest("hex");

// A tiny stand-in for the nodejs-mobile release, served from this machine.
async function serve(t, files) {
  const zip = zipSync(files);
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.end(zip);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(path.join(os.tmpdir(), "velora-libnode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    url: "http://127.0.0.1:" + server.address().port + "/nodejs-mobile.zip",
    sha: sha(zip),
    dir: path.join(dir, "libnode"),
    parent: dir,
    hits: () => hits,
  };
}

const release = () => ({
  "bin/arm64-v8a/libnode.so": bytes("arm64 library"),
  "bin/x86_64/libnode.so": bytes("x86_64 library"),
  "bin/armeabi-v7a/libnode.so": bytes("32-bit library"),
  "include/node/node.h": bytes("// header"),
  "include/node/v8/v8.h": bytes("// nested header"),
});

test("fetchLibnode unpacks only the 64-bit libraries and the headers, then skips the download", async (t) => {
  const s = await serve(t, release());
  const first = await fetchLibnode({ url: s.url, sha: s.sha, dir: s.dir });
  assert.equal(first.downloaded, true);
  assert.equal(readFileSync(path.join(s.dir, "bin/arm64-v8a/libnode.so"), "utf8"), "arm64 library");
  assert.equal(readFileSync(path.join(s.dir, "bin/x86_64/libnode.so"), "utf8"), "x86_64 library");
  assert.equal(readFileSync(path.join(s.dir, "include/node/v8/v8.h"), "utf8"), "// nested header");
  assert.ok(!existsSync(path.join(s.dir, "bin/armeabi-v7a")), "32-bit phones are not supported");

  const second = await fetchLibnode({ url: s.url, sha: s.sha, dir: s.dir });
  assert.equal(second.downloaded, false);
  assert.equal(s.hits(), 1);
});

test("fetchLibnode refuses a download that does not match the pinned checksum and leaves nothing behind", async (t) => {
  const s = await serve(t, release());
  await assert.rejects(
    fetchLibnode({ url: s.url, sha: "0".repeat(64), dir: s.dir }),
    /does not match the pinned checksum/,
  );
  assert.deepEqual(readdirSync(s.parent), []);
});

test("fetchLibnode refuses a zip entry that climbs out of the folder", async (t) => {
  const s = await serve(t, { ...release(), "include/node/../../evil.txt": bytes("x") });
  await assert.rejects(fetchLibnode({ url: s.url, sha: s.sha, dir: s.dir }), /Unsafe path/);
  assert.deepEqual(readdirSync(s.parent), []);
});

test("fetchLibnode reports a release that lacks a needed library", async (t) => {
  const { "bin/x86_64/libnode.so": _, ...partial } = release();
  const s = await serve(t, partial);
  await assert.rejects(fetchLibnode({ url: s.url, sha: s.sha, dir: s.dir }), /no bin\/x86_64\/libnode\.so/);
});
