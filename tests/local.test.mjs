import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { harness } from "./harness.mjs";
import { digestFile } from "../public/digest.js";
import { safeName } from "../server/util.mjs";
const sha = (b) => createHash("sha256").update(b).digest("hex");

test("a Nearby offer can be accepted before hashing while the final digest still covers every byte", async (t) => {
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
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
        ...(sha256 ? { "x-velora-sha256": sha256 } : {}),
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
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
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
  // One ticket covers this file's download and preview links, and nothing else.
  assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("Path=" + file + "/;"));
  assert.ok(granted.body.path.startsWith(file + "/"));
  const cookie = setCookie.split(";")[0];
  const downloaded = await h.send(h.base + granted.body.path, { headers: { cookie } });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await h.call(file + "/verify", receiver.token, { sha256: digest })).body.state, "verified");
  assert.ok((await h.send(h.base + granted.body.path, { headers: { cookie } })).status >= 400);
});

test("local invites expire and the host can pair a device with a fresh QR", async (t) => {
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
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
  const h = await harness({listen:process.env.VELORA_TEST_TRANSPORT==="tcp"});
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
test("Nearby join codes need host approval, expire, are single use and rate limited", async (t) => {
  const listen = process.env.VELORA_TEST_TRANSPORT === "tcp";
  const h = await harness({ listen });
  t.after(h.cleanup);
  const invite = async () => (await h.call("/api/invite", h.hostToken, {})).body;
  const ask = (code, name) => h.call("/api/join-code", "", { code, name });
  const status = (asked) =>
    h.call("/api/join-code/status", "", { request: asked.request, ticket: asked.ticket });
  const decide = (request, allow, token = h.hostToken) =>
    h.call("/api/join-code/decide", token, { request, allow });

  const first = await invite();
  assert.match(first.code, /^\d{6}$/);
  assert.ok(Math.abs(first.codeExpires - Date.now() - 300000) < 5000);
  const wrong = String((Number(first.code) + 1) % 1e6).padStart(6, "0");
  assert.equal((await ask(wrong)).r.status, 403);

  // A wrong guess leaves the invite usable; the right code (spaces allowed) asks the host.
  const asked = (await ask(first.code.slice(0, 3) + " " + first.code.slice(3), "Laptop B")).body;
  assert.equal((await status(asked)).body.state, "pending");
  assert.equal((await status({ ...asked, ticket: "x".repeat(43) })).r.status, 404);
  const [group, token] = new URL(first.url).hash.slice(6).split(".");
  assert.equal((await h.call("/api/join", "", { group, token })).r.status, 403);
  assert.equal((await ask(first.code)).r.status, 403);

  // Only the host can decide. A denied device learns it once.
  const other = await h.join();
  assert.equal((await decide(asked.request, true, other.token)).r.status, 404);
  assert.equal((await status(asked)).body.state, "pending");
  await decide(asked.request, false);
  assert.equal((await status(asked)).body.state, "denied");
  assert.equal((await status(asked)).body.state, "expired");

  // Allowed: the device is paired and its token works.
  const second = await invite();
  const allowed = (await ask(second.code, "Laptop C")).body;
  await decide(allowed.request, true);
  const paired = (await status(allowed)).body;
  assert.equal(paired.state, "approved");
  const state = (await h.call("/api/state", paired.token)).body;
  assert.equal(state.device, paired.device);
  assert.ok(state.devices.some((d) => d.id === paired.device && d.name === "Laptop C"));
  assert.equal((await status(allowed)).body.state, "expired");

  // Codes expire after 5 minutes, unanswered requests after 60 seconds.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const late = await invite();
  t.mock.timers.tick(300001);
  assert.equal((await ask(late.code)).r.status, 403);
  const fresh = await invite();
  const waiting = (await ask(fresh.code)).body;
  t.mock.timers.tick(60001);
  assert.equal((await status(waiting)).body.state, "expired");
  t.mock.timers.reset();

  // One address gets 20 code attempts per 10 minutes.
  const limited = await harness({ listen });
  t.after(limited.cleanup);
  for (let i = 0; i < 20; i++)
    assert.equal((await limited.call("/api/join-code", "", { code: "000000" })).r.status, 403);
  assert.equal((await limited.call("/api/join-code", "", { code: "000000" })).r.status, 429);
});

test("the old VimalShare data folder moves to .velora once and keeps its contents", async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { existsSync } = await import("node:fs");
  const os = await import("node:os");
  const { dataDir } = await import("../server/local.mjs");
  const home = await mkdtemp(path.join(os.tmpdir(), "velora-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".vimalshare"));
  await writeFile(path.join(home, ".vimalshare", "devices.json"), '{"phone":1}');
  assert.equal(dataDir(home), path.join(home, ".velora"));
  assert.equal(existsSync(path.join(home, ".vimalshare")), false);
  assert.equal(await readFile(path.join(home, ".velora", "devices.json"), "utf8"), '{"phone":1}');
  // Once moved, an old folder that appears later is left alone.
  await mkdir(path.join(home, ".vimalshare"));
  assert.equal(dataDir(home), path.join(home, ".velora"));
  assert.equal(existsSync(path.join(home, ".vimalshare")), true);
});

test("texts between paired devices reach the recipient, report delivery and stay off the disk", async (t) => {
  const { io } = await import("socket.io-client");
  const { readdir, readFile: read } = await import("node:fs/promises");
  const h = await harness({ listen: true });
  t.after(h.cleanup);
  const phone = await h.join();
  const open = (token) =>
    new Promise((resolve, reject) => {
      const s = io(h.base, { auth: { token }, transports: ["websocket"], reconnection: false });
      t.after(() => s.close());
      s.on("connect", () => resolve(s));
      s.on("connect_error", reject);
    });
  const host = await open(h.hostToken),
    phoneSocket = await open(phone.token);
  const arrived = new Promise((resolve) =>
    host.on("message", (m, ack) => {
      ack();
      resolve(m);
    }),
  );
  const status = new Promise((resolve) => phoneSocket.on("message-status", resolve));

  // Phone to laptop: delivered to the host socket, and the phone hears it was delivered.
  const sent = await h.call("/api/messages", phone.token, { to: "host", text: "Your code is 482913" });
  assert.equal(sent.r.status, 201);
  assert.equal(sent.body.message.state, "sent");
  const m = await arrived;
  assert.equal(m.text, "Your code is 482913");
  assert.equal(m.from, phone.device);
  assert.equal(m.fromName, "Test phone");
  assert.equal(m.secret, false);
  assert.deepEqual(await status, { id: sent.body.message.id, state: "delivered" });

  // Laptop to phone, as a secret; the phone's list holds both, with its own marked delivered.
  const reply = await h.call("/api/messages", h.hostToken, { to: phone.device, text: "WIFI=Bluebird", secret: true });
  assert.equal(reply.r.status, 201);
  const list = (await h.call("/api/messages", phone.token)).body.messages;
  assert.deepEqual(list.map((x) => [x.text, x.secret, x.state]), [
    ["Your code is 482913", false, "delivered"],
    ["WIFI=Bluebird", true, undefined],
  ]);

  // Refused: unknown token, sending to yourself or an unknown device, empty or oversized text.
  const refused = async (token, body) => (await h.call("/api/messages", token, body)).r.status;
  assert.equal(await refused("x".repeat(43), { to: "host", text: "hi" }), 401);
  assert.equal(await refused(phone.token, { to: phone.device, text: "hi" }), 400);
  assert.equal(await refused(phone.token, { to: "f".repeat(32), text: "hi" }), 400);
  assert.equal(await refused(phone.token, { to: "host", text: "   " }), 400);
  assert.equal(await refused(phone.token, { to: "host", text: "x".repeat(32001) }), 400);
  assert.equal(await refused(phone.token, { to: "host", text: "x".repeat(170 * 1024) }), 413);

  // Nothing about the texts reaches the disk.
  const files = await readdir(h.data, { recursive: true, withFileTypes: true });
  for (const f of files.filter((x) => x.isFile())) {
    const content = await read(path.join(f.parentPath ?? f.path, f.name), "utf8");
    assert.equal(content.includes("482913") || content.includes("Bluebird"), false, f.name);
  }

  // Clearing empties only this device's copy.
  assert.equal((await h.call("/api/messages/clear", phone.token, {})).r.status, 200);
  assert.equal((await h.call("/api/messages", phone.token)).body.messages.length, 0);
  assert.equal((await h.call("/api/messages", h.hostToken)).body.messages.length, 2);

  // At most 60 texts a minute from one device (8 were counted above).
  let limited = 0;
  for (let i = 0; i < 60; i++)
    if ((await refused(phone.token, { to: "host", text: "n" + i })) === 429) limited++;
  assert.ok(limited > 0, "rate limit applies");
});

test("previews stream a received file inline, safely typed, only to its receiver", async (t) => {
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const phone = await h.join(),
    other = await h.join();
  // Sends bytes from one device to another and returns the transfer's API path.
  const deliver = async (from, to, toToken, name, bytes) => {
    const offer = await h.call("/api/files", from, {
      recipient: to, name, size: bytes.length, expected: sha(bytes),
    });
    const file = "/api/files/" + offer.body.id;
    await h.call(file + "/action", toToken, { action: "accept" });
    await h.call(file + "/chunk?offset=0", from, undefined, {
      method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream" },
    });
    await h.call(file + "/finish", from, { sha256: sha(bytes) });
    return file;
  };
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
      "1f15c4890000000d49444154789c6360f80f000001010000a1c5a5f50000000049454e44ae426082",
    "hex",
  );

  // The laptop previews a photo it received and saved.
  const photo = await deliver(phone.token, "host", h.hostToken, "photo.png", png);
  const ticket = await h.call(photo + "/ticket", h.hostToken, {});
  assert.equal(ticket.r.status, 200);
  const cookie = ticket.r.headers.get("set-cookie").split(";")[0];
  const shown = await h.send(h.base + photo + "/preview", { headers: { cookie } });
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get("content-type"), "image/png");
  assert.match(shown.headers.get("content-disposition"), /^inline;/);
  assert.match(shown.headers.get("content-security-policy"), /^sandbox;/);
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), png);
  const part = await h.send(h.base + photo + "/preview", { headers: { cookie, range: "bytes=0-7" } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 8);
  // Another device cannot preview it, with or without a ticket of its own: the laptop does
  // not even confirm the transfer exists.
  const denied = (status) => assert.ok([403, 404].includes(status), "got " + status);
  denied((await h.call(photo + "/ticket", other.token, {})).r.status);
  denied((await h.call(photo + "/preview", other.token)).r.status);
  assert.equal((await h.send(h.base + photo + "/preview")).status, 401);

  // A page is never served as a page.
  const page = await deliver(phone.token, "host", h.hostToken, "page.html", Buffer.from("<script>alert(1)</script>"));
  const pageTicket = await h.call(page + "/ticket", h.hostToken, {});
  const pageCookie = pageTicket.r.headers.get("set-cookie").split(";")[0];
  const pageShown = await h.send(h.base + page + "/preview", { headers: { cookie: pageCookie } });
  assert.equal(pageShown.headers.get("content-type"), "application/octet-stream");

  // A phone previews the laptop's waiting copy before saving it, with its download ticket.
  const doc = await deliver(h.hostToken, phone.device, phone.token, "notes.pdf", Buffer.from("%PDF-1.4 test"));
  const phoneTicket = await h.call(doc + "/ticket", phone.token, {});
  const phoneCookie = phoneTicket.r.headers.get("set-cookie").split(";")[0];
  const phoneShown = await h.send(h.base + doc + "/preview", { headers: { cookie: phoneCookie } });
  assert.equal(phoneShown.status, 200);
  assert.equal(phoneShown.headers.get("content-type"), "application/pdf");
  // The same cookie still downloads it.
  assert.equal((await h.send(h.base + doc + "/download", { headers: { cookie: phoneCookie } })).status, 200);
});

test("files sent together are accepted or declined as one request, later ones included", async (t) => {
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const phone = await h.join(),
    other = await h.join();
  const batch = { id: "0f8fad5b-d9cb-469f-a165-70867728950e", count: 3, bytes: 30 };
  const offer = (name, b = batch) =>
    h.call("/api/files", phone.token, {
      recipient: "host", name, size: 10, expected: null, batch: b,
    });
  const act = (token, id, action) =>
    h.call("/api/batches/" + id + "/action", token, { action });
  for (const bad of [{ ...batch, id: "nope" }, { ...batch, count: 1 }, { ...batch, count: 1001 }, "x"])
    assert.equal((await offer("bad.bin", bad)).r.status, 400);
  const first = await offer("one.jpg"),
    second = await offer("two.jpg");
  assert.equal(first.r.status, 201);
  assert.deepEqual(first.body.batch, batch);
  assert.equal(first.body.state, "offered");
  // Only the recipient answers for the batch; a third device does not even see it.
  assert.equal((await act(phone.token, batch.id, "accept")).r.status, 403);
  assert.equal((await act(other.token, batch.id, "accept")).r.status, 404);
  assert.equal((await act(h.hostToken, batch.id, "launch")).r.status, 400);
  const accepted = await act(h.hostToken, batch.id, "accept");
  assert.equal(accepted.r.status, 200);
  assert.deepEqual(
    accepted.body.transfers.map((x) => [x.name, x.state]).sort(),
    [["one.jpg", "active"], ["two.jpg", "active"]],
  );
  assert.ok(accepted.body.transfers.every((x) => !("batchAccepted" in x)));
  // A file of the accepted batch offered afterwards starts without asking.
  const third = await offer("three.jpg");
  assert.equal(third.body.state, "active");
  // Declining a batch stops its files, and its later files wait for an answer again.
  const later = { ...batch, id: "7c9e6679-7425-40de-944b-e07fc1f90ae7" };
  await offer("four.jpg", later);
  assert.equal((await act(h.hostToken, later.id, "accept")).r.status, 200);
  const declined = await act(h.hostToken, later.id, "cancel");
  assert.deepEqual(declined.body.transfers.map((x) => x.state), ["cancelled"]);
  assert.equal((await offer("five.jpg", later)).body.state, "offered");
  // The sender can cancel its own batch too.
  const cancelled = await act(phone.token, batch.id, "cancel");
  assert.ok(cancelled.body.transfers.every((x) => x.state === "cancelled"));
  for (const id of [first.body.id, second.body.id])
    assert.equal(
      (await h.call("/api/state", h.hostToken)).body.transfers.find((x) => x.id === id).state,
      "cancelled",
    );
  // Big batches fit in the sender's queue.
  for (let i = 0; i < 100; i++)
    assert.equal(
      (await h.call("/api/files", other.token, { recipient: "host", name: i + ".jpg", size: 1, expected: null })).r.status,
      201,
    );
});

test("a file sent to everyone is uploaded once and every device takes that copy", async (t) => {
  const denied = (status) => assert.ok([403, 404].includes(status), "got " + status);
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const phone = await h.join(),
    other = await h.join();
  const bytes = randomBytes(5000),
    digest = sha(bytes);
  const toAll = (name, extra = {}) =>
    h.call("/api/files", phone.token, { recipient: "*", name, size: bytes.length, expected: null, ...extra });
  const state = async (token) => (await h.call("/api/state", token)).body.transfers;
  const deliveryOf = async (token, carrier) => (await state(token)).find((x) => x.via === carrier);
  const act = (id, token, action) => h.call("/api/files/" + id + "/action", token, { action });
  const put = (id, offset, chunk) =>
    h.call("/api/files/" + id + "/chunk?offset=" + offset, phone.token, undefined, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: chunk,
    });

  const sent = await toAll("trip.jpg");
  assert.equal(sent.r.status, 201);
  assert.equal(sent.body.recipient, "*");
  const carrier = sent.body.id;
  const forHost = await deliveryOf(h.hostToken, carrier),
    forOther = await deliveryOf(other.token, carrier);
  assert.equal(forHost.state, "offered");
  assert.equal(forOther.state, "offered");
  assert.equal(forHost.sender, phone.device);
  // The sender sees its one upload and a delivery per device; a device sees only its own.
  assert.equal((await state(phone.token)).filter((x) => x.via === carrier).length, 2);
  assert.ok(!(await state(other.token)).some((x) => x.id === carrier || x.id === forHost.id));
  denied((await h.call("/api/files/" + carrier + "/ticket", other.token, {})).r.status);

  // Nothing is uploaded until a device says yes.
  assert.equal((await put(carrier, 0, bytes.subarray(0, 100))).r.status, 409);
  assert.equal((await act(forHost.id, h.hostToken, "accept")).body.state, "active");
  // A device's delivery is not an upload of its own and cannot be paused alone.
  assert.equal((await put(forHost.id, 0, bytes)).r.status, 403);
  assert.equal((await act(forHost.id, h.hostToken, "pause")).r.status, 409);
  assert.equal((await put(carrier, 0, bytes.subarray(0, 3000))).body.offset, 3000);
  assert.equal((await deliveryOf(h.hostToken, carrier)).offset, 3000);
  await put(carrier, 3000, bytes.subarray(3000));
  assert.equal((await h.call("/api/files/" + carrier + "/finish", phone.token, { sha256: digest })).body.state, "ready");
  // The laptop saves its own file; the shared copy stays for the device still to answer.
  assert.equal((await deliveryOf(h.hostToken, carrier)).state, "verified");
  assert.deepEqual(await readFile(path.join(h.destination, "trip.jpg")), bytes);
  const copy = path.join(h.data, "transfers", ".velora-" + carrier + ".part");
  assert.deepEqual(await readFile(copy), bytes);

  // A device that answers later gets the file at once, from the same copy.
  assert.equal((await act(forOther.id, other.token, "accept")).body.state, "ready");
  const ticket = await h.call("/api/files/" + forOther.id + "/ticket", other.token, {});
  const cookie = ticket.r.headers.get("set-cookie").split(";")[0];
  const got = await h.send(h.base + "/api/files/" + forOther.id + "/download", { headers: { cookie } });
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), bytes);
  // Once every device has it, the copy goes and the sender sees the file delivered.
  assert.equal((await h.call("/api/files/" + forOther.id + "/verify", other.token, { sha256: digest })).body.state, "verified");
  assert.equal((await state(phone.token)).find((x) => x.id === carrier).state, "verified");
  await assert.rejects(readFile(copy), { code: "ENOENT" });

  // When every device declines, nothing is uploaded and the send ends.
  const unwanted = (await toAll("unwanted.jpg")).body.id;
  for (const token of [h.hostToken, other.token])
    assert.equal((await act((await deliveryOf(token, unwanted)).id, token, "cancel")).body.state, "cancelled");
  assert.equal((await state(phone.token)).find((x) => x.id === unwanted).state, "cancelled");

  // When the sender calls it off, every device's request ends too.
  const called = (await toAll("called-off.jpg")).body.id;
  await act((await deliveryOf(h.hostToken, called)).id, h.hostToken, "accept");
  assert.equal((await act(called, phone.token, "cancel")).body.state, "cancelled");
  for (const token of [h.hostToken, other.token])
    assert.equal((await deliveryOf(token, called)).state, "cancelled");

  // Files sent to everyone together: one Accept all per device, and later files follow it.
  const batch = { id: "3f2b6c1e-8a4d-4e5f-9b7a-1c2d3e4f5a6b", count: 2, bytes: 2 * bytes.length };
  const first = (await toAll("one.jpg", { batch })).body.id;
  const accepted = await h.call("/api/batches/" + batch.id + "/action", h.hostToken, { action: "accept" });
  assert.deepEqual(accepted.body.transfers.map((x) => [x.name, x.state]), [["one.jpg", "active"]]);
  const second = (await toAll("two.jpg", { batch })).body.id;
  assert.equal((await deliveryOf(h.hostToken, second)).state, "active");
  assert.equal((await deliveryOf(other.token, second)).state, "offered");
  assert.equal((await deliveryOf(other.token, first)).state, "offered");

  // Each send counts once against the sender's queue, however many devices it goes to.
  for (let i = 0; i < 170; i++)
    assert.equal((await toAll(i + ".jpg")).r.status, 201);
});

test("a photo request carries a thumbnail that stays in memory and never reaches the disk", async (t) => {
  const h = await harness({ listen: process.env.VELORA_TEST_TRANSPORT === "tcp" });
  t.after(h.cleanup);
  const phone = await h.join(),
    other = await h.join();
  const thumb = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP" + "A".repeat(300) + "==";
  const photo = Buffer.from("not a real photo, only bytes");
  const offer = (to, body = {}) =>
    h.call("/api/files", phone.token, { recipient: to, name: "p.jpg", size: photo.length, expected: null, ...body });
  const seen = async (token, id) => (await h.call("/api/state", token)).body.transfers.find((x) => x.id === id);

  const sent = await offer("host", { thumb });
  assert.equal(sent.r.status, 201);
  assert.equal(sent.body.thumb, thumb);
  // The laptop sees it on the request, and the sender sees it too.
  assert.equal((await seen(h.hostToken, sent.body.id)).thumb, thumb);
  assert.equal((await seen(phone.token, sent.body.id)).thumb, thumb);
  // It survives the upload's progress updates and the accept.
  const file = "/api/files/" + sent.body.id;
  const accepted = await h.call(file + "/action", h.hostToken, { action: "accept" });
  assert.equal(accepted.body.thumb, thumb);
  await h.call(file + "/chunk?offset=0", phone.token, undefined, {
    method: "PUT",
    body: photo.subarray(0, 10),
    headers: { "content-type": "application/octet-stream" },
  });
  assert.equal((await seen(h.hostToken, sent.body.id)).thumb, thumb);

  // Something that is not a small picture is dropped; the request still goes through.
  for (const bad of [
    "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/jpeg;base64," + "A".repeat(16_100),
    "<img src=x onerror=alert(1)>",
    12345,
  ]) {
    const result = await offer("host", { thumb: bad });
    assert.equal(result.r.status, 201);
    assert.ok(!("thumb" in result.body), String(bad).slice(0, 30));
  }
  assert.ok(!("thumb" in (await offer("host")).body));

  // Sent to everyone, every device's copy shows the one thumbnail.
  const all = await offer("*", { thumb });
  assert.equal(all.body.thumb, thumb);
  for (const token of [h.hostToken, other.token]) {
    const copy = (await h.call("/api/state", token)).body.transfers.find((x) => x.via === all.body.id);
    assert.equal(copy.thumb, thumb);
  }

  // A picture of someone's photo is not kept in the laptop's files.
  const folder = path.join(h.data, "transfers");
  const saved = await Promise.all((await readdir(folder)).map((n) => readFile(path.join(folder, n)).catch(() => Buffer.alloc(0))));
  assert.ok(saved.length > 0);
  assert.ok(saved.every((b) => !b.includes("data:image") && !b.includes("/9j/")));
});
