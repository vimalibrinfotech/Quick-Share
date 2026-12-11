import { Server } from "socket.io";
import Redis from "ioredis";
import { createAdapter } from "@socket.io/redis-adapter";
import { createHmac } from "node:crypto";
import path from "node:path";
import { createWebServer, listen } from "./http.mjs";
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
        const room = id(),
          invite = secret();
        await set("invite:" + hash(invite), room, 600);
        const link = origin + "/#remote=" + invite;
        return json(res, {
          token: await grant(room, "owner"),
          role: "owner",
          url: link,
          qr: qrSvg(link),
          expires: Date.now() + 600000,
        });
      }
      if (url.pathname === "/api/rooms/join") {
        await rate("join:" + ip, 180, 600);
        if (typeof body.invite !== "string" || body.invite.length !== 43)
          fail(400, "Invalid invite.");
        const room = await take("invite:" + hash(body.invite));
        if (!room) fail(410, "Link expired or already used.");
        return json(res, { token: await grant(room, "guest"), role: "guest" });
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
  });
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
    close: async () => {
      await new Promise((r) => io.close(r));
      await sub?.quit();
      await redis?.quit();
    },
  };
}
