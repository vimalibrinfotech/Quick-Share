import test from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.mjs";

// On a phone the hotspot can start (or stop) after the server is up, so the list of the
// device's own addresses is a function that is asked again each time, not a list fixed at start.
test("the server follows a changing list of its own addresses without a restart", async (t) => {
  const here = { address: "127.0.0.1", label: "Test network" };
  const hotspot = { address: "192.168.43.1", label: "ap0" };
  let list = [here];
  const h = await harness({ listen: false, adapters: () => list });
  t.after(h.cleanup);
  const state = async () => (await h.call("/api/state", h.hostToken)).body;
  const invite = (body) => h.call("/api/invite", h.hostToken, body);

  let s = await state();
  assert.deepEqual(s.adapters, [here]);
  assert.equal(s.address, "127.0.0.1");

  // The hotspot is not on yet: an invite for its address is refused.
  const early = await invite({ address: hotspot.address });
  assert.equal(early.r.status, 409);
  assert.match(early.body.error, /Wi-Fi|hotspot/i);
  assert.doesNotMatch(early.body.error, /laptop/i, "the host may be a phone");

  // The hotspot comes up: the next request sees it, and the invite link carries its address.
  list = [hotspot, here];
  s = await state();
  assert.deepEqual(s.adapters, [hotspot, here]);
  assert.equal(s.address, hotspot.address, "the first address is offered by default");
  const live = await invite({ address: hotspot.address });
  assert.equal(live.r.status, 200);
  assert.match(live.body.url, /^http:\/\/192\.168\.43\.1:\d+\/#join=/);

  // The hotspot goes away: the default falls back, and its address is refused again.
  list = [here];
  s = await state();
  assert.deepEqual(s.adapters, [here]);
  assert.equal(s.address, "127.0.0.1");
  assert.equal((await invite({ address: hotspot.address })).r.status, 409);
  assert.match((await invite({})).body.url, /^http:\/\/127\.0\.0\.1:\d+\/#join=/);
});
