import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { harness } from "./remote-harness.mjs";

// Offers a random file from `sender`, has `receiver` accept it, and returns both sides' rows.
async function offer(h, sender, receiver, name, size = 8_900_003) {
  const bytes = randomBytes(size);
  await sender.send(new File([bytes], name));
  await h.wait(() => [...receiver.items.values()].some((i) => i.name === name));
  const item = [...receiver.items.values()].find((i) => i.name === name);
  return { bytes, item };
}

test("remote binary protocol waits for approval, pauses, reconnects and verifies both directions", async (t) => {
  const h = await harness(t),
    { a, b, connect, wait, files, errors, seen } = h;
  connect();
  for (const [sender, receiver, name] of [
    [a, b, "first"],
    [b, a, "second"],
  ]) {
    const { bytes, item } = await offer(h, sender, receiver, name + ".bin");
    assert.equal(item.state, "offered");
    assert.equal(item.offset, 0);
    const original = sender.channel.send;
    let interrupted = false;
    sender.channel.send = (data) => {
      if (
        typeof data === "string" &&
        JSON.parse(data).op === "block" &&
        JSON.parse(data).offset > 0 &&
        !interrupted
      ) {
        interrupted = true;
        setImmediate(() => {
          a.reset();
          b.reset();
          connect();
        });
        return;
      }
      if (!interrupted || typeof data === "string") original(data);
    };
    await receiver.action(item, "accept");
    await receiver.action(item, "pause");
    await wait(() => sender.items.get(item.id).state === "paused");
    await receiver.action(item, "resume");
    await wait(() => sender.items.get(item.id).state === "verified");
    assert.equal(interrupted, true);
    assert.equal(item.state, "verified");
    assert.ok(item.startedAt >= item.created);
    assert.ok(item.completedAt >= item.startedAt);
    assert.equal(sender.items.get(item.id).startedAt, item.startedAt);
    assert.equal(sender.items.get(item.id).completedAt, item.completedAt);
    assert.deepEqual(files.get("velora-" + item.id).bytes, bytes);
  }
  assert.deepEqual(errors, []);
  assert.ok(seen.deepest > 1, "the sender keeps several blocks in flight");
});

test("the server pipe carries encrypted blocks, rejects altered ones and falls back to the DataChannel", async (t) => {
  const h = await harness(t, { pipe: "always" }),
    { a, b, connect, wait, files, errors, pipes, seen } = h;
  connect();
  await wait(() => a.pipeReady && b.pipeReady);
  assert.equal(a.route, "Fast relay");

  // 1. Blocks go over the pipe only, and the server never sees the plain bytes.
  {
    const { bytes, item } = await offer(h, a, b, "pipe.bin");
    const probe = bytes.subarray(1000, 1064);
    let plainSeen = false;
    pipes.tamper = (frame) => {
      if (Buffer.from(frame).includes(probe)) plainSeen = true;
    };
    await b.action(item, "accept");
    await wait(() => a.items.get(item.id).state === "verified");
    assert.deepEqual(files.get("velora-" + item.id).bytes, bytes);
    assert.equal(seen.channelFrames, 0, "no file bytes on the DataChannel");
    assert.ok(pipes.frames >= 9, "every block went through the pipe");
    assert.equal(plainSeen, false, "pipe frames are encrypted");
  }

  // 2. An altered frame is refused: the receiver stops using the pipe and the
  //    transfer finishes over the DataChannel.
  {
    let altered = false;
    pipes.tamper = (frame) => {
      if (!altered) {
        altered = true;
        frame[frame.length - 1] ^= 1;
      }
    };
    const { bytes, item } = await offer(h, b, a, "altered.bin");
    await a.action(item, "accept");
    await wait(() => b.items.get(item.id).state === "verified", 30000);
    assert.equal(altered, true);
    assert.equal(a.pipeReady, false, "the receiver dropped the pipe");
    assert.ok(seen.channelFrames > 0, "the DataChannel finished the file");
    assert.deepEqual(files.get("velora-" + item.id).bytes, bytes);
  }

  // 3. A pipe that breaks mid-transfer: the sender continues on the DataChannel,
  //    the pipe reconnects, and the file still verifies.
  {
    pipes.tamper = null;
    a.reset();
    b.reset();
    connect();
    await wait(() => a.pipeReady && b.pipeReady);
    const before = pipes.frames;
    let broken = false;
    pipes.tamper = () => {
      if (!broken && pipes.frames - before === 3) {
        broken = true;
        setImmediate(() => pipes.guest.close());
      }
    };
    const { bytes, item } = await offer(h, a, b, "broken.bin");
    await b.action(item, "accept");
    await wait(() => a.items.get(item.id).state === "verified", 30000);
    assert.equal(broken, true);
    assert.deepEqual(files.get("velora-" + item.id).bytes, bytes);
    await wait(() => a.pipeReady && b.pipeReady, 5000);
  }
  assert.deepEqual(errors, []);
});

test("a relayed route seen by only one side still opens the pipe on both", async (t) => {
  const h = await harness(t),
    { a, b, connect, wait, files, errors, seen } = h;
  connect({ relay: "owner" });
  await wait(() => a.pipeReady && b.pipeReady);
  assert.equal(a.route, "Fast relay");
  const { bytes, item } = await offer(h, b, a, "guest-to-owner.bin", 3_000_000);
  await a.action(item, "accept");
  await wait(() => b.items.get(item.id).state === "verified");
  assert.deepEqual(files.get("velora-" + item.id).bytes, bytes);
  assert.equal(seen.channelFrames, 0, "no file bytes on the DataChannel");
  assert.deepEqual(errors, []);
});

test("texts reach the other device once, report delivery and wait out a dropped connection", async (t) => {
  const h = await harness(t),
    { a, b, connect, wait, errors, inbox } = h;
  connect();
  // Owner to guest, then a secret back.
  const first = a.sendMessage("Your code is 482913");
  await wait(() => inbox.guest.some((m) => m.id === first.id));
  await wait(() => a.messages.find((m) => m.id === first.id).state === "delivered");
  const back = b.sendMessage("API_KEY=abc\nDEBUG=1", true);
  await wait(() => a.messages.some((m) => m.id === back.id && m.secret));
  assert.equal(b.messages.find((m) => m.id === back.id).from, "guest");

  // While the connection is down the text waits, then goes once when it returns.
  a.reset();
  b.reset();
  const queued = a.sendMessage("sent while offline");
  assert.equal(a.messages.find((m) => m.id === queued.id).state, "sending");
  connect();
  await wait(() => a.messages.find((m) => m.id === queued.id).state === "delivered");
  // Another reconnect resends nothing new: no duplicates on the guest.
  a.reset();
  b.reset();
  connect();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(inbox.guest.filter((m) => m.id === queued.id).length, 1);
  assert.deepEqual(
    inbox.arrived.map(([role, text]) => role + ":" + text),
    ["guest:Your code is 482913", "owner:API_KEY=abc\nDEBUG=1", "guest:sent while offline"],
  );

  // Malformed texts and texts claiming the wrong sender are refused.
  const bad = (message) => b.message(JSON.stringify({ op: "message", message }));
  const good = { id: "3f2c9a1e-0000-4000-8000-0000000000aa", from: "owner", to: "guest", text: "hi", secret: false, at: Date.now() };
  await assert.rejects(bad({ ...good, from: "guest" }), /Invalid message/);
  await assert.rejects(bad({ ...good, text: "x".repeat(32_001) }), /Invalid message/);
  await assert.rejects(bad({ ...good, secret: "no" }), /Invalid message/);
  assert.equal(b.messages.some((m) => m.id === good.id), false);

  // Clearing empties this side only.
  b.clearMessages();
  assert.equal(b.messages.length, 0);
  assert.ok(a.messages.length >= 3);
  assert.deepEqual(errors, []);
});

test("files sent together are accepted once, including ones offered after the answer", async (t) => {
  const h = await harness(t),
    { a, b, connect, wait, files, errors } = h;
  connect();
  const parts = [randomBytes(300_001), randomBytes(5), randomBytes(1_200_000)];
  const batch = {
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    count: parts.length,
    bytes: parts.reduce((n, p) => n + p.length, 0),
  };
  await a.send(new File([parts[0]], "one.jpg"), batch);
  await wait(() => b.items.size === 1);
  for (const item of b.items.values()) {
    assert.equal(item.state, "offered");
    assert.deepEqual({ ...item.batch }, batch);
  }
  // The second file lands while the answer is still checking storage: it is not left behind.
  let release;
  const gate = new Promise((r) => (release = r));
  const ensureSpace = b.ensureSpace;
  b.ensureSpace = async (bytes) => {
    await gate;
    return ensureSpace.call(b, bytes);
  };
  const answering = b.acceptBatch(batch.id);
  await a.send(new File([parts[1]], "two.jpg"), batch);
  await wait(() => b.items.size === 2);
  b.ensureSpace = ensureSpace;
  release();
  await answering;
  // The third file is offered after the receiver said yes to the batch: it starts by itself.
  await a.send(new File([parts[2]], "three.jpg"), batch);
  await wait(
    () =>
      a.items.size === 3 &&
      [...a.items.values()].every((x) => x.state === "verified"),
  );
  for (const [i, name] of ["one.jpg", "two.jpg", "three.jpg"].entries()) {
    const got = [...b.items.values()].find((x) => x.name === name);
    assert.equal(got.state, "verified");
    assert.deepEqual(files.get("velora-" + got.id).bytes, parts[i]);
  }
  // Declining a whole batch cancels its files on both sides and stops later ones starting.
  const second = { ...batch, id: "7c9e6679-7425-40de-944b-e07fc1f90ae7" };
  await a.send(new File([parts[0]], "four.jpg"), second);
  await a.send(new File([parts[1]], "five.jpg"), second);
  await wait(() => b.items.size === 5);
  await b.cancelBatch(second.id);
  await wait(() =>
    [...a.items.values()]
      .filter((x) => x.batch?.id === second.id)
      .every((x) => x.state === "cancelled"),
  );
  assert.deepEqual(errors, []);
});

test("a photo's thumbnail arrives with its offer, stays out of storage and comes back on a reload", async (t) => {
  const h = await harness(t),
    { a, b, connect, wait, store, errors } = h;
  connect();
  const thumb = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP" + "A".repeat(300) + "==";
  await a.send(new File([randomBytes(2000)], "one.jpg"), undefined, thumb);
  await a.send(new File([randomBytes(2000)], "two.jpg"));
  await wait(() => b.items.size === 2);
  const get = (name) => [...b.items.values()].find((x) => x.name === name);
  assert.equal(get("one.jpg").thumb, thumb);
  assert.equal(get("two.jpg").thumb, undefined);
  // Neither side keeps a thumbnail in session storage, where many photos would fill the quota.
  const stored = [...store.values()].join("");
  assert.ok(stored.includes("one.jpg"));
  assert.ok(!stored.includes("data:image") && !stored.includes("/9j/"));
  // A thumbnail that is not a small picture is dropped; the offer still arrives.
  const original = a.post;
  a.post = function (data) {
    if (data.op === "offer" && data.item.name === "bad.jpg") data.item.thumb = "data:image/svg+xml;base64,PHN2Zz4=";
    return original.call(this, data);
  };
  await a.send(new File([randomBytes(2000)], "bad.jpg"), undefined, thumb);
  a.post = original;
  await wait(() => b.items.size === 3);
  assert.equal(get("bad.jpg").state, "offered");
  assert.equal(get("bad.jpg").thumb, undefined);
  // After a reload the receiver has the request without its thumbnail; the sender's next offer
  // (sent again on every reconnect) brings it back.
  get("one.jpg").thumb = undefined;
  a.reset();
  b.reset();
  connect();
  await wait(() => get("one.jpg").thumb === thumb);
  assert.deepEqual(errors, []);
});
