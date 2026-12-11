import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { startRemote } from "../server/remote.mjs";
import { inject } from "./inject.mjs";

test("100 isolated room pairs get expiring single-use invitations and scoped TURN credentials", async (t) => {
  const origin = "http://127.0.0.1:4243",
    secret = "unit-test-key";
  const app = await startRemote({
    origin,
    listen: false,
    test: true,
    createLimit: 110,
    turnSecret: secret,
    turnUrls: ["turn:turn.example:3478"],
  });
  t.after(app.close);
  const post = async (path, body = {}, token = "") => {
    const res = await inject(app.web, origin + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const create = async () => {
    const result = await post("/api/rooms");
    assert.equal(result.status, 200);
    return result.data;
  };
  const pairs = await Promise.all(
    Array.from({ length: 100 }, async () => {
      const owner = await create(),
        invite = new URL(owner.url).hash.slice(8);
      const guest = await post("/api/rooms/join", { invite });
      assert.equal(guest.status, 200);
      const { data } = await post("/api/ice", {}, guest.data.token),
        turn = data.iceServers[0];
      assert.equal(
        turn.credential,
        createHmac("sha1", secret).update(turn.username).digest("base64"),
      );
      return { owner, guest, invite, username: turn.username };
    }),
  );
  assert.equal(new Set(pairs.map((p) => p.username)).size, 100);
  assert.equal(
    (await post("/api/rooms/join", { invite: pairs[0].invite })).status,
    410,
  );
  assert.equal((await post("/api/ice")).status, 401);
  assert.equal((await post("/api/files", { size: 12 })).status, 404);
  const blocked = await inject(app.web, origin + "/api/config", {
    headers: { origin: "https://unknown.example" },
  });
  assert.equal(blocked.status, 403);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const expired = await create();
  t.mock.timers.tick(600001);
  assert.equal(
    (
      await post("/api/rooms/join", {
        invite: new URL(expired.url).hash.slice(8),
      })
    ).status,
    410,
  );
});
