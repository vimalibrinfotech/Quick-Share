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
    assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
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
    assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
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
    assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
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
    assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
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
  assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
  assert.equal(seen.channelFrames, 0, "no file bytes on the DataChannel");
  assert.deepEqual(errors, []);
});
