import test from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.mjs";

// The web screen words itself for the device that hosts: a phone running the Android app says
// "phone", the desktop app says nothing and the screen keeps saying "laptop".
test("the config says what kind of device hosts, only when it is told", async (t) => {
  const phone = await harness({ listen: false, hostKind: "phone" });
  t.after(phone.cleanup);
  assert.equal((await phone.call("/api/config")).body.hostKind, "phone");

  const laptop = await harness({ listen: false });
  t.after(laptop.cleanup);
  const config = (await laptop.call("/api/config")).body;
  assert.equal(config.mode, "nearby");
  assert.equal("hostKind" in config, false);
});
