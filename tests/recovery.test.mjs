import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { Inbox } from "../server/inbox.mjs";
import { hash, GiB } from "../server/util.mjs";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

async function waitForPartial(file, size) {
  for (let i = 0; i < 200; i++) {
    if ((await stat(file)).size === size) return;
    await delay(5);
  }
  assert.fail("The simulated upload did not write its partial chunk.");
}

test("durable byte offsets survive restart and concurrent requests do not append twice", async (t) => {
  const top = await mkdtemp(path.join(os.tmpdir(), "velora-recovery-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const folder = path.join(top, "receive"),
    create = () =>
      new Inbox(path.join(top, "state"), folder, 20 * GiB, 262144, () => {});
  let inbox = create();
  const bytes = Buffer.from("a file sent across two connections");
  let meta = await inbox.offer("sender", "host", {
    name: "saved.txt",
    size: bytes.length,
    expected: hash(bytes),
  });
  let item = inbox.get(meta.id, "sender");
  t.mock.timers.enable({ apis: ["Date"], now: meta.created });
  t.mock.timers.tick(60_000);
  await inbox.action(item, "host", "accept");
  const startedAt = Date.now();
  assert.equal(item.startedAt, startedAt);
  await inbox.chunk(item, "sender", 0, 9, [bytes.subarray(0, 9)]);
  const stalled = new PassThrough();
  const pending = assert.rejects(inbox.chunk(item, "sender", 9, 9, stalled), { status: 409 });
  stalled.write(bytes.subarray(9, 12));
  await waitForPartial(item.partial, 12);
  await assert.rejects(
    inbox.chunk(item, "sender", 9, 9, [bytes.subarray(9, 18)]),
    { status: 409 },
  );
  await inbox.action(item, "host", "pause");
  await pending;
  assert.equal(stalled.destroyed, true);
  assert.deepEqual(await readFile(item.partial), bytes.subarray(0, 9));
  assert.equal(item.state, "paused");
  inbox = create();
  item = inbox.get(meta.id, "sender");
  assert.equal(item.offset, 9);
  assert.equal(item.state, "paused");
  assert.equal(item.startedAt, startedAt);
  await inbox.action(item, "sender", "resume");
  await assert.rejects(
    inbox.chunk(item, "sender", 9, 5, [bytes.subarray(9, 11)]),
    { status: 400 },
  );
  assert.equal(item.offset, 9);
  await inbox.chunk(item, "sender", 9, bytes.length - 9, [bytes.subarray(9)]);
  await writeFile(path.join(folder, "saved.txt"), "keep me");
  t.mock.timers.tick(12_000);
  const completed = await inbox.finish(item, "sender", hash(bytes));
  assert.equal(completed.completedAt - completed.startedAt, 12_000);
  assert.equal(
    await readFile(path.join(folder, "saved.txt"), "utf8"),
    "keep me",
  );
  assert.deepEqual(await readFile(path.join(folder, "saved (1).txt")), bytes);
  t.mock.timers.tick(2_000);
  const retried = await inbox.finish(item, "sender", hash(bytes));
  assert.equal(retried.state, "verified");
  assert.equal(retried.completedAt, completed.completedAt);
  const empty = await inbox.offer("sender", "host", {
    name: "empty",
    size: 0,
    expected: hash(""),
  });
  const zero = inbox.get(empty.id, "host");
  await inbox.action(zero, "host", "accept");
  await inbox.finish(zero, "sender", hash(""));
  assert.equal((await readFile(path.join(folder, "empty"))).length, 0);
  await assert.rejects(
    inbox.offer("sender", "host", {
      name: "large",
      size: 20 * GiB + 1,
      expected: hash(""),
    }),
    { status: 400 },
  );
  const offer = await inbox.offer("sender", "host", {
    name: "cancel",
    size: 1,
    expected: hash("x"),
  });
  const cancelled = inbox.get(offer.id, "sender");
  await inbox.action(cancelled, "host", "accept");
  await inbox.action(cancelled, "sender", "cancel");
  assert.ok(!(await readdir(folder)).some((n) => n.endsWith(".part")));
});

test("an abandoned upload releases its lock on inactivity or recipient cancellation", { timeout: 4000 }, async (t) => {
  const top = await mkdtemp(path.join(os.tmpdir(), "velora-idle-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const inbox = new Inbox(path.join(top, "state"), path.join(top, "downloads"), 1024, 1024, () => {}, 100);
  const offer = await inbox.offer("phone", "host", { name: "idle.bin", size: 4, expected: hash("abcd") });
  const item = inbox.get(offer.id, "host");
  await inbox.action(item, "host", "accept");
  await inbox.chunk(item, "phone", 0, 2, [Buffer.from("ab")]);
  for (const cancel of [false, true]) {
    const stuck = new PassThrough();
    const done = assert.rejects(inbox.chunk(item, "phone", 2, 2, stuck), { status: 409 });
    stuck.write("c");
    await waitForPartial(item.partial, 3);
    if (cancel) await inbox.action(item, "host", "cancel");
    await done;
    assert.equal(stuck.destroyed, true);
    assert.equal(item.offset, 2);
    if (!cancel) assert.deepEqual(await readFile(item.partial), Buffer.from("ab"));
  }
  assert.equal(item.state, "cancelled");
  await assert.rejects(readFile(item.partial), { code: "ENOENT" });
});
