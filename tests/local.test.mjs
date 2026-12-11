import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { harness } from "./harness.mjs";
import { digestFile } from "../public/digest.js";
import { safeName } from "../server/util.mjs";
const sha = (b) => createHash("sha256").update(b).digest("hex");

test("a Nearby offer can be accepted before hashing while the final digest still covers every byte", async (t) => {
  const h = await harness({ listen: process.env.VIMALSHARE_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const phone = await h.join();
  const content = Buffer.from("nearby transfer with a late checksum");
  const digest = sha(content);
  const offer = async (name) => {
    const result = await h.call("/api/files", phone.token, {
      recipient: "host",
      name,
      size: content.length,
      expected: null,
    });
    assert.equal(result.r.status, 201);
    assert.equal(result.body.expected, null);
    return "/api/files/" + result.body.id;
  };
  const accept = (file) => h.call(file + "/action", h.hostToken, { action: "accept" });
  const put = (file, offset, bytes, sha256) =>
    h.call(file + "/chunk?offset=" + offset, phone.token, undefined, {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        ...(sha256 ? { "x-vimalshare-sha256": sha256 } : {}),
      },
      body: bytes,
    });
  const finish = (file, sha256) => h.call(file + "/finish", phone.token, { sha256 });

  const good = await offer("late-digest.bin");
  assert.equal((await put(good, 0, content)).r.status, 409);
  assert.equal((await accept(good)).r.status, 200);
  assert.equal((await put(good, 0, content.subarray(0, 10))).body.offset, 10);
  assert.equal((await put(good, 10, content.subarray(10), digest)).body.offset, content.length);
  const state = await h.call("/api/state", phone.token);
  assert.equal(state.body.transfers[0].expected, digest);
  assert.equal((await finish(good, null)).r.status, 400);
  assert.equal((await finish(good, sha("different original"))).r.status, 422);
  assert.equal((await finish(good, digest)).body.state, "verified");
  assert.deepEqual(await readFile(path.join(h.destination, "late-digest.bin")), content);

  const bad = await offer("corrupt-prefix.bin");
  await accept(bad);
  await put(bad, 0, Buffer.alloc(10));
  await put(bad, 10, content.subarray(10));
  assert.equal((await finish(bad, digest)).r.status, 422);
  await assert.rejects(readFile(path.join(h.destination, "corrupt-prefix.bin")), { code: "ENOENT" });
});

test("streaming SHA-256 matches Node across padding and read boundaries", async () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1048575, 1048576, 1048599]) {
    const b = randomBytes(n);
    const offsets = [];
    assert.equal(await digestFile(new Blob([b]), (bytesRead) => offsets.push(bytesRead)), sha(b));
    assert.equal(offsets.at(-1), n);
    if (n > 1048576) assert.equal(offsets[0], 1048576);
    assert.ok(offsets.every((offset, i) => i === 0 || offset > offsets[i - 1]));
  }
  assert.equal(safeName("../../CON.txt"), "_CON.txt");
});
test("two hotspot guests can share a file using a recipient-scoped download cookie", async (t) => {
  const h = await harness({ listen: process.env.VIMALSHARE_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const sender = await h.join();
  const receiver = await h.join();
  const bytes = Buffer.from("two phones on one hotspot");
  const digest = sha(bytes);
  const offer = await h.call("/api/files", sender.token, {
    recipient: receiver.device, name: "hotspot.txt", size: bytes.length, expected: digest,
  });
  assert.equal(offer.r.status, 201);
  const file = "/api/files/" + offer.body.id;
  await h.call(file + "/action", receiver.token, { action: "accept" });
  await h.call(file + "/chunk?offset=0", sender.token, undefined, {
    method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream" },
  });
  assert.equal((await h.call(file + "/finish", sender.token, { sha256: digest })).body.state, "ready");
  assert.equal((await h.call(file + "/ticket", sender.token, {})).r.status, 403);
  const granted = await h.call(file + "/ticket", receiver.token, {});
  assert.equal(granted.r.status, 200);
  const setCookie = granted.r.headers.get("set-cookie");
  assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("Path=" + granted.body.path));
  const cookie = setCookie.split(";")[0];
  const downloaded = await h.send(h.base + granted.body.path, { headers: { cookie } });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await h.call(file + "/verify", receiver.token, { sha256: digest })).body.state, "verified");
  assert.ok((await h.send(h.base + granted.body.path, { headers: { cookie } })).status >= 400);
});

test("local invites expire and the host can pair a device with a fresh QR", async (t) => {
  const h = await harness({ listen: process.env.VIMALSHARE_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const issued = await h.call("/api/invite", h.hostToken, {});
  const [group, token] = new URL(issued.body.url).hash.slice(6).split(".");
  t.mock.timers.tick(600001);
  assert.equal((await h.call("/api/join", "", { group, token })).r.status, 403);
  const peer = await h.join();
  assert.equal((await h.call("/api/state", peer.token)).body.device, peer.device);
});
test("private one-use invite, receiver approval, interrupted retry, digest and range downloads", async (t) => {
  const h = await harness({listen:process.env.VIMALSHARE_TEST_TRANSPORT==="tcp"});
  t.after(h.cleanup);
  const a = await h.join(),
    other = await h.join();
  assert.equal(
    (await h.call("/api/join", "", { group: a.group, token: a.joinToken })).r
      .status,
    403,
  );
  assert.equal((await h.call("/api/state", "")).r.status, 401);
  assert.equal((await h.call("/api/invite", a.token, {})).r.status, 404);
  const bytes = randomBytes(500000),
    expected = sha(bytes);
  const offer = async (sender, recipient, name, size, digest) => {
    const result = await h.call("/api/files", sender, {
      recipient,
      name,
      size,
      expected: digest,
    });
    assert.equal(result.r.status, 201);
    return "/api/files/" + result.body.id;
  };
  const file = await offer(
    a.token,
    "host",
    "../video.bin",
    bytes.length,
    expected,
  );
  const chunk = (f, who, offset, b) =>
    h.call(f + "/chunk?offset=" + offset, who, undefined, {
      method: "PUT",
      body: b,
      headers: { "content-type": "application/octet-stream" },
    });
  assert.equal(
    (await chunk(file, a.token, 0, bytes.subarray(0, 10))).r.status,
    409,
  );
  assert.equal(
    (await h.call(file + "/action", other.token, { action: "accept" })).r
      .status,
    404,
  );
  await h.call(file + "/action", h.hostToken, { action: "accept" });
  assert.equal(
    (await chunk(file, a.token, 0, bytes.subarray(0, 250000))).body.offset,
    250000,
  );
  await h.call(file + "/action", a.token, { action: "pause" });
  assert.equal(
    (await chunk(file, a.token, 250000, bytes.subarray(250000))).r.status,
    409,
  );
  await h.call(file + "/action", h.hostToken, { action: "resume" });
  assert.equal(
    (await chunk(file, a.token, 0, bytes.subarray(0, 250000))).r.status,
    409,
  );
  assert.equal(
    (await chunk(file, a.token, 250000, bytes.subarray(250000))).body.offset,
    bytes.length,
  );
  assert.equal(
    (await h.call(file + "/finish", a.token, { sha256: expected })).body.state,
    "verified",
  );
  assert.deepEqual(
    await readFile(path.join(h.destination, "video.bin")),
    bytes,
  );
  const small = bytes.subarray(0, 1000),
    digest = sha(small),
    back = await offer(h.hostToken, a.device, "hello.dat", 1000, digest);
  await h.call(back + "/action", a.token, { action: "accept" });
  await chunk(back, h.hostToken, 0, small);
  await h.call(back + "/finish", h.hostToken, { sha256: digest });
  const denied = await h.send(h.base + back + "/download", {
    headers: { authorization: "Bearer " + other.token },
  });
  assert.equal(denied.status, 404);
  const range = await h.send(h.base + back + "/download", {
    headers: { authorization: "Bearer " + a.token, range: "bytes=40-89" },
  });
  assert.equal(range.status, 206);
  assert.deepEqual(
    Buffer.from(await range.arrayBuffer()),
    small.subarray(40, 90),
  );
  assert.equal(
    (await h.call(back + "/verify", a.token, { sha256: digest })).body.state,
    "verified",
  );
  const bad = await offer(
    a.token,
    "host",
    "bad.dat",
    1000,
    sha(Buffer.alloc(1000)),
  );
  await h.call(bad + "/action", h.hostToken, { action: "accept" });
  await chunk(bad, a.token, 0, small);
  assert.equal(
    (
      await h.call(bad + "/finish", a.token, {
        sha256: sha(Buffer.alloc(1000)),
      })
    ).r.status,
    422,
  );
});
