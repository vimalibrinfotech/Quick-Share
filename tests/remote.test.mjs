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

test("6-digit join codes need owner approval, expire, are single use and rate limited", async (t) => {
  const origin = "http://127.0.0.1:4243",
    start = () => startRemote({ origin, listen: false, test: true });
  const app = await start();
  t.after(app.close);
  const post = async (path, body = {}, token = "", target = app) => {
    const res = await inject(target.web, origin + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const status = (asked) =>
    post("/api/rooms/code/status", {
      request: asked.request,
      ticket: asked.ticket,
    });
  const owner = (await post("/api/rooms")).data;
  assert.match(owner.code, /^\d{6}$/);
  assert.ok(Math.abs(owner.codeExpires - Date.now() - 300000) < 5000);
  const wrong = String((Number(owner.code) + 1) % 1e6).padStart(6, "0");
  assert.equal((await post("/api/rooms/code", { code: wrong })).status, 410);
  assert.equal((await post("/api/rooms/code", { code: "12ab56" })).status, 400);

  // Spaces are ignored. Entering the code asks the owner and uses the code up.
  const spaced = owner.code.slice(0, 3) + " " + owner.code.slice(3);
  const asked = (await post("/api/rooms/code", { code: spaced, name: "Laptop B" })).data;
  assert.equal((await status(asked)).data.state, "pending");
  assert.equal(
    (await status({ request: asked.request, ticket: "x".repeat(43) })).status,
    404,
  );
  assert.equal((await post("/api/rooms/code", { code: owner.code })).status, 410);

  // Only the room's own owner can decide.
  const other = (await post("/api/rooms")).data;
  await app.decideJoin(other.token, asked.request, true);
  assert.equal((await status(asked)).data.state, "pending");
  await app.decideJoin(owner.token, asked.request, false);
  assert.equal((await status(asked)).data.state, "denied");
  assert.equal((await status(asked)).data.state, "expired");

  // A fresh invite gives a new code; allowing it admits the device as the room's guest.
  const renewed = await post("/api/rooms/renew", {}, owner.token);
  assert.equal(renewed.status, 200);
  assert.match(renewed.data.code, /^\d{6}$/);
  const again = (await post("/api/rooms/code", { code: renewed.data.code })).data;
  await app.decideJoin(owner.token, again.request, true);
  const approved = (await status(again)).data;
  assert.equal(approved.state, "approved");
  assert.equal(approved.role, "guest");
  assert.equal((await status(again)).data.state, "expired");
  assert.equal((await post("/api/ice", {}, approved.token)).status, 200);
  assert.equal(
    (await post("/api/rooms/renew", {}, approved.token)).status,
    403,
  );

  // The single guest slot is used, so the link and further invites stop working.
  const invite = new URL(renewed.data.url).hash.slice(8);
  assert.equal((await post("/api/rooms/join", { invite })).status, 410);
  assert.equal((await post("/api/rooms/renew", {}, owner.token)).status, 409);

  // Codes expire after 5 minutes and unanswered requests after 60 seconds.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const later = (await post("/api/rooms")).data;
  t.mock.timers.tick(300001);
  assert.equal((await post("/api/rooms/code", { code: later.code })).status, 410);
  const fresh = (await post("/api/rooms/renew", {}, later.token)).data;
  const waiting = (await post("/api/rooms/code", { code: fresh.code })).data;
  t.mock.timers.tick(60001);
  assert.equal((await status(waiting)).data.state, "expired");

  // One address gets 20 code attempts per 10 minutes.
  const limited = await start();
  t.after(limited.close);
  for (let i = 0; i < 20; i++)
    assert.equal(
      (await post("/api/rooms/code", { code: "000000" }, "", limited)).status,
      410,
    );
  assert.equal(
    (await post("/api/rooms/code", { code: "000000" }, "", limited)).status,
    429,
  );
});
