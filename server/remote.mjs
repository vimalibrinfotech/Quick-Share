import { Server } from "socket.io";
import Redis from "ioredis";
import { createAdapter } from "@socket.io/redis-adapter";
import { createHmac, randomInt } from "node:crypto";
import path from "node:path";
import { createWebServer, listen } from "./http.mjs";
import { attachPipe } from "./pipe.mjs";
import { id, secret, hash, fail, json, jsonBody, qrSvg, GiB } from "./util.mjs";

export async function startRemote(opts = {}) {
  const origin = new URL(opts.origin).origin;
  if (
    !origin.startsWith("https://") &&
    !(opts.test && origin.startsWith("http://127.0.0.1:"))
  )
    throw Error("Public origin must use HTTPS.");
  if (!opts.redisUrl && !opts.test)
    throw Error("Set REDIS_URL for the remote service.");
  if (!opts.test && (!opts.turnSecret || !opts.turnUrls?.length))
    throw Error("Configure TURN_URLS and TURN_SECRET.");
  const redis = opts.redisUrl
    ? new Redis(opts.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 })
    : null;
  if (redis) await redis.connect();
  const memory = new Map(),
    key = (k) => "vimalshare:" + k;
  const get = async (k) => {
    if (redis) return redis.get(key(k));
    const v = memory.get(k);
    return v && v.exp > Date.now() ? v.val : null;
  };
  const set = async (k, v, ttl) => {
    if (redis) await redis.set(key(k), v, "EX", ttl);
    else memory.set(k, { val: v, exp: Date.now() + ttl * 1000 });
  };
  const take = async (k) => {
    if (redis) return redis.getdel(key(k));
    const v = memory.get(k);
    memory.delete(k);
    return v && v.exp > Date.now() ? v.val : null;
  };
  // Set only when no live value exists. Keeps join codes unique among active rooms.
  const claim = async (k, v, ttl) => {
    if (redis) return (await redis.set(key(k), v, "EX", ttl, "NX")) === "OK";
    const current = memory.get(k);
    if (current && current.exp > Date.now()) return false;
    memory.set(k, { val: v, exp: Date.now() + ttl * 1000 });
    return true;
  };
  async function rate(k, max, seconds) {
    if (redis) {
      const n = await redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
        1,
        key(k),
        seconds,
      );
      if (Number(n) > max) fail(429, "Please try again later.");
    } else {
      const current = Number((await get(k)) || 0);
      if (current >= max) fail(429, "Please try again later.");
      await set(k, String(current + 1), seconds);
    }
  }
  const auth = async (token) => {
    if (typeof token !== "string" || token.length !== 43)
      fail(401, "Link session expired.");
    const encoded = await get("device:" + hash(token));
    if (!encoded) fail(401, "Link session expired.");
    return JSON.parse(encoded);
  };
  async function grant(room, role) {
    const token = secret();
    await set("device:" + hash(token), JSON.stringify({ room, role }), 86400);
    return token;
  }
  // A room admits one guest. Its "slot" key exists until a link join or an approved code join takes it.
  const INVITE_TTL = 600,
    CODE_TTL = 300,
    REQUEST_TTL = 60;
  async function issueInvite(room) {
    const invite = secret();
    await set("invite:" + hash(invite), room, INVITE_TTL);
    let code;
    for (let i = 0; i < 10 && !code; i++) {
      const candidate = String(randomInt(0, 1_000_000)).padStart(6, "0");
      if (await claim("code:" + candidate, room, CODE_TTL)) code = candidate;
    }
    if (!code) fail(503, "Please try again later.");
    const link = origin + "/#remote=" + invite,
      now = Date.now();
    return {
      url: link,
      qr: qrSvg(link),
      expires: now + INVITE_TTL * 1000,
      code,
      codeExpires: now + CODE_TTL * 1000,
    };
  }
  // A 6-digit code is guessable, so a code join waits for the owner to allow it.
  async function decide({ room, role }, request, allow) {
    if (
      role !== "owner" ||
      typeof request !== "string" ||
      !/^[a-f0-9]{32}$/.test(request)
    )
      return;
    const encoded = await get("request:" + request);
    if (!encoded) return;
    const r = JSON.parse(encoded);
    if (r.room !== room || r.state !== "pending") return;
    r.state =
      allow === true && (await take("slot:" + room)) ? "approved" : "denied";
    await set("request:" + request, JSON.stringify(r), REQUEST_TTL);
  }
  function allowed(req) {
    return (
      req.headers.host === new URL(origin).host &&
      (!req.headers.origin || req.headers.origin === origin)
    );
  }
  const portConfig = { mode: "remote", maxSize: 20 * GiB, chunkSize: 262144 };
  const web = createWebServer(
    opts.webRoot || path.resolve("out"),
    allowed,
    async (req, res, url) => {
      if (req.method === "GET" && url.pathname === "/api/config")
        return json(res, portConfig);
      if (req.method === "GET" && url.pathname === "/api/health")
        return json(res, { ready: !redis || redis.status === "ready" });
      if (req.method !== "POST") fail(404, "Unknown endpoint.");
      const body = await jsonBody(req);
      // The supplied reverse proxy overwrites X-Real-IP. Trust only an explicitly configured proxy.
      const ip = opts.trustProxy
        ? String(req.headers["x-real-ip"] || req.socket.remoteAddress)
        : req.socket.remoteAddress;
      if (url.pathname === "/api/rooms") {
        await rate("create:" + ip, opts.createLimit || 30, 600);
        const room = id();
        await set("slot:" + room, "1", 86400);
        return json(res, {
          token: await grant(room, "owner"),
          role: "owner",
          ...(await issueInvite(room)),
        });
      }
      if (url.pathname === "/api/rooms/join") {
        await rate("join:" + ip, 180, 600);
        if (typeof body.invite !== "string" || body.invite.length !== 43)
          fail(400, "Invalid invite.");
        const room = await take("invite:" + hash(body.invite));
        if (!room || !(await take("slot:" + room)))
          fail(410, "Link expired or already used.");
        return json(res, { token: await grant(room, "guest"), role: "guest" });
      }
      if (url.pathname === "/api/rooms/code") {
        await rate("code-try:" + ip, 20, 600);
        const code =
          typeof body.code === "string" ? body.code.replace(/\s/g, "") : "";
        if (!/^\d{6}$/.test(code)) fail(400, "Enter the 6-digit code.");
        // Single use from the moment it is entered, whatever the owner decides.
        const room = await take("code:" + code);
        if (!room || !(await get("slot:" + room)))
          fail(410, "Code expired or already used.");
        const name =
          (typeof body.name === "string" ? body.name : "")
            .replace(/[\x00-\x1f\x7f<>]/g, "")
            .trim()
            .slice(0, 40) || "Another device";
        const request = id(),
          ticket = secret();
        await set(
          "request:" + request,
          JSON.stringify({ room, name, ticket: hash(ticket), state: "pending" }),
          REQUEST_TTL,
        );
        io.to(room + ":owner").emit("join-request", { id: request, name });
        return json(res, { request, ticket });
      }
      if (url.pathname === "/api/rooms/code/status") {
        await rate("code-status:" + ip, 300, 600);
        if (
          typeof body.request !== "string" ||
          !/^[a-f0-9]{32}$/.test(body.request) ||
          typeof body.ticket !== "string"
        )
          fail(400, "Invalid request.");
        const encoded = await get("request:" + body.request);
        if (!encoded) return json(res, { state: "expired" });
        const r = JSON.parse(encoded);
        if (r.ticket !== hash(body.ticket)) fail(404, "Unknown request.");
        if (r.state === "pending") return json(res, { state: "pending" });
        // Hand the answer out once, so only one poll can receive the guest token.
        if (!(await take("request:" + body.request)))
          return json(res, { state: "expired" });
        if (r.state === "approved")
          return json(res, {
            state: "approved",
            token: await grant(r.room, "guest"),
            role: "guest",
          });
        return json(res, { state: "denied" });
      }
      if (url.pathname === "/api/rooms/renew") {
        const d = await auth(
          req.headers.authorization?.replace(/^Bearer /, ""),
        );
        if (d.role !== "owner") fail(403, "Only the link owner can renew it.");
        await rate("renew:" + d.room, 30, 3600);
        if (!(await get("slot:" + d.room)))
          fail(
            409,
            "A device already joined this session. Leave it to invite another.",
          );
        return json(res, await issueInvite(d.room));
      }
      if (url.pathname === "/api/ice") {
        const d = await auth(
          req.headers.authorization?.replace(/^Bearer /, ""),
        );
        await rate("ice:" + d.room, 150, 3600);
        const username =
          Math.floor(Date.now() / 1000 + 3600) + ":" + d.room + "-" + d.role;
        const credential = opts.turnSecret
          ? createHmac("sha1", opts.turnSecret)
              .update(username)
              .digest("base64")
          : "";
        const iceServers = [];
        if (opts.stunUrl) iceServers.push({ urls: opts.stunUrl });
        if (opts.turnUrls?.length)
          iceServers.push({ urls: opts.turnUrls, username, credential });
        return json(res, {
          iceServers,
          iceTransportPolicy: opts.forceRelay ? "relay" : "all",
        });
      }
      fail(404, "Unknown endpoint.");
    },
  );
  const io = new Server(web, {
    serveClient: false,
    transports: ["websocket"],
    maxHttpBufferSize: 65536,
    allowRequest: (req, cb) => cb(null, allowed(req)),
    // The file pipe answers upgrades on its own path and refuses the rest itself.
    destroyUpgrade: false,
  });
  const pipe = attachPipe(web, { auth, allowed });
  const sub = redis?.duplicate();
  if (sub) {
    await sub.connect();
    io.adapter(createAdapter(redis, sub));
  }
  io.use(async (s, next) => {
    try {
      s.data = await auth(s.handshake.auth.token);
      next();
    } catch {
      next(Error("Link expired."));
    }
  });
  io.on("connection", async (s) => {
    const { room, role } = s.data,
      peer = room + ":" + (role === "owner" ? "guest" : "owner");
    await s.join(room + ":" + role);
    s.to(peer).emit("peer");
    s.on("ready", () => s.to(peer).emit("peer"));
    if (role === "owner")
      s.on("join-decision", (msg) => {
        void decide(s.data, msg?.id, msg?.allow).catch(() => {});
      });
    let count = 0;
    const reset = setInterval(() => {
      count = 0;
    }, 10000);
    s.on("signal", (msg) => {
      if (++count > 250) return s.disconnect(true);
      if (
        msg &&
        ["offer", "answer", "candidate"].includes(msg.type) &&
        JSON.stringify(msg).length < 60000
      )
        s.to(peer).emit("signal", msg);
    });
    const expires = setTimeout(() => s.disconnect(true), 86400000);
    s.on("disconnect", () => {
      clearInterval(reset);
      clearTimeout(expires);
      io.to(peer).emit("left");
    });
  });
  const port =
    opts.test && opts.listen === false
      ? opts.port || 4243
      : await listen(web, opts.port ?? 4243, opts.bind || "0.0.0.0");
  return {
    port,
    web,
    // Same path as an owner's "join-decision" socket message; lets tests decide without a socket.
    decideJoin: async (token, request, allow) =>
      decide(await auth(token), request, allow),
    close: async () => {
      pipe.close();
      await new Promise((r) => io.close(r));
      await sub?.quit();
      await redis?.quit();
    },
  };
}
