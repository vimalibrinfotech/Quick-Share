import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { harness } from "./harness.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");

// The Android app stops sharing after a while with nothing happening. The server tells it when
// something does happen: a guest asks for something, or a transfer moves. The host's own screen
// polls all the time, so its requests must not count.
test("onActivity hears guests and transfers, but not the host's own requests", async (t) => {
  let heard = 0;
  const h = await harness({ listen: false, onActivity: () => heard++ });
  t.after(h.cleanup);

  await h.call("/api/state", h.hostToken);
  await h.call("/api/state", h.hostToken);
  await h.call("/api/invite", h.hostToken, {});
  assert.equal(heard, 0, "the host polling and inviting is not activity");

  const guest = await h.join();
  assert.ok(heard > 0, "pairing a guest is activity");

  let before = heard;
  assert.equal((await h.call("/api/state", guest.token)).r.status, 200);
  assert.ok(heard > before, "a guest request is activity");

  before = heard;
  const offer = await h.call("/api/files", h.hostToken, {
    recipient: guest.device,
    name: "hello.txt",
    size: 3,
    expected: sha("abc"),
  });
  assert.equal(offer.r.status, 201);
  assert.ok(heard > before, "a transfer moving is activity, even when the host started it");
});

test("a hook that throws never breaks a request", async (t) => {
  const h = await harness({
    listen: false,
    onActivity: () => {
      throw new Error("the hook is broken");
    },
  });
  t.after(h.cleanup);
  const guest = await h.join();
  assert.equal((await h.call("/api/state", guest.token)).r.status, 200);
});
