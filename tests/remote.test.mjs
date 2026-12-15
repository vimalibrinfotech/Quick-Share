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

test("the file pipe pairs only the two devices of a room and forwards their binary frames", async (t) => {
  const { createServer } = await import("node:net");
  const { WebSocket } = await import("ws");
  const { PIPE_FRAME } = await import("../server/pipe.mjs");
  const port = await new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const origin = "http://127.0.0.1:" + port;
  const app = await startRemote({ origin, test: true, bind: "127.0.0.1", port });
  t.after(app.close);
  const post = async (path, body = {}) =>
    (
      await fetch(origin + path, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
      })
    ).json();
  const owner = await post("/api/rooms"),
    guest = await post("/api/rooms/join", { invite: new URL(owner.url).hash.slice(8) }),
    stranger = await post("/api/rooms");
  assert.ok(owner.token && guest.token && stranger.token);

  const sockets = [];
  t.after(() => sockets.forEach((ws) => ws.terminate()));
  // Opens a pipe socket that records its messages and its close code.
  const open = (token, opts = {}) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + (opts.path || "/api/pipe"), {
      origin: opts.origin || origin,
    });
    sockets.push(ws);
    ws.inbox = [];
    ws.waiters = [];
    ws.on("message", (data, binary) => {
      const m = binary ? Buffer.from(data) : data.toString();
      const w = ws.waiters.shift();
      if (w) w(m);
      else ws.inbox.push(m);
    });
    ws.closed = new Promise((r) => ws.on("close", (code) => r(code)));
    ws.refused = new Promise((r) => ws.on("unexpected-response", (_, res) => r(res.statusCode)));
    ws.on("error", () => {});
    if (token !== undefined) ws.on("open", () => ws.send(JSON.stringify({ token })));
    return ws;
  };
  const next = (ws, ms = 2000) =>
    ws.inbox.length
      ? Promise.resolve(ws.inbox.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error("No message")), ms);
          ws.waiters.push((m) => {
            clearTimeout(timer);
            resolve(m);
          });
        });

  // Wrong origin or path: refused before any WebSocket exists.
  assert.equal(await open(owner.token, { origin: "https://evil.example" }).refused, 403);
  assert.equal(await open(owner.token, { path: "/api/other" }).refused, 403);
  // No valid token: closed.
  assert.equal(await open("x".repeat(43)).closed, 4003);
  const silent = open();
  await new Promise((r) => silent.on("open", r));
  silent.send(Buffer.from([1]));
  assert.equal(await silent.closed, 4001);

  // The owner and guest of one room pair; another room's owner does not join them.
  const o = open(owner.token),
    g = open(guest.token),
    s = open(stranger.token);
  assert.equal(await next(o), '{"type":"paired"}');
  assert.equal(await next(g), '{"type":"paired"}');
  await assert.rejects(next(s, 300));

  // Binary frames reach the partner unchanged, in both directions, and nobody else.
  o.send(Buffer.from([1, 2, 3]));
  assert.deepEqual(await next(g), Buffer.from([1, 2, 3]));
  g.send(Buffer.from([4, 5]));
  assert.deepEqual(await next(o), Buffer.from([4, 5]));
  await assert.rejects(next(s, 300));

  // A reconnecting guest replaces its old socket.
  const g2 = open(guest.token);
  assert.equal(await g.closed, 4000);
  assert.equal(await next(g2), '{"type":"paired"}');
  assert.equal(await next(o), '{"type":"paired"}');

  // When the guest leaves, the owner hears about it.
  g2.close();
  assert.equal(await next(o), '{"type":"unpaired"}');

  // Frames larger than one block are refused.
  o.send(Buffer.alloc(PIPE_FRAME + 1));
  assert.equal(await o.closed, 1009);
});
