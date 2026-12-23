import { Server } from "socket.io";
import { randomInt } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { existsSync, renameSync } from "node:fs";
import { Inbox } from "./inbox.mjs";
import { createWebServer, listen } from "./http.mjs";
import {
  id,
  secret,
  hash,
  json,
  jsonBody,
  qrSvg,
  interfaces,
  limit,
  fail,
  DAY,
  GiB,
  saveJSON,
  readJSON,
} from "./util.mjs";

// The app was called VimalShare: move its private data folder to the new name once, so paired
// devices and unfinished transfers carry over. If the move fails, keep using the old folder.
export function dataDir(home = os.homedir()) {
  const current = path.join(home, ".velora"),
    old = path.join(home, ".vimalshare");
  if (!existsSync(current) && existsSync(old))
    try {
      renameSync(old, current);
    } catch {
      return old;
    }
  return current;
}

export async function startLocal(options = {}) {
  const data = options.data || dataDir();
  const deviceFile = path.join(data, "devices.json"),
    settingsFile = path.join(data, "settings.json");
  const settings = readJSON(settingsFile, {});
  const hostToken = secret(),
    group = id(),
    devices = readJSON(deviceFile, {}),
    live = new Map(),
    seen = new Map();
  const maxChunkSize = 16 * 1024 ** 2;
  const hostName = options.name || os.hostname(),
    chunkSize = limit(options.chunkSize, 262144, 16384, maxChunkSize);
  const maxSize = limit(options.maxSize, 20 * GiB, 1, 20 * GiB);
  // `options.adapters` is a list, or a function asked each time: on a phone the hotspot can start
  // after the server, and its address has to be accepted from then on.
  const adapters = () =>
    typeof options.adapters === "function"
      ? options.adapters()
      : (options.adapters ?? interfaces());
  const chooseAddress = () =>
    adapters().find((a) => a.address === settings.address)?.address ||
    adapters()[0]?.address;
  // `options.onActivity` is told when a guest does something or a transfer moves (the Android app
  // stops sharing after a while with none). It must never get in the way of a request.
  const activity = () => {
    try {
      options.onActivity?.();
    } catch {}
  };
  const inbox = new Inbox(
    path.join(data, "transfers"),
    options.destination ||
      settings.destination ||
      path.join(os.homedir(), "Downloads", "Velora"),
    maxSize,
    maxChunkSize,
    (t) => {
      activity();
      for (const device of [t.sender, t.recipient])
        io.to(device).emit("transfer", inbox.view(t));
    },
  );
  let invite = null,
    port;
  const recent = new Map(),
    tickets = new Map(),
    codeAttempts = new Map(),
    statusAttempts = new Map(),
    requests = new Map(),
    messageAttempts = new Map();
  // Texts between devices: in memory only, never written to disk, gone after an hour.
  const MAX_TEXT = 32000,
    KEEP = 100,
    MESSAGE_TTL = 3600000;
  const messages = new Map(),
    // Sender copies by message id, to report delivery back.
    outgoing = new Map();
  function remember(device, message) {
    const list = messages.get(device) || [];
    list.push(message);
    messages.set(device, list.slice(-KEEP));
  }
  function delivered(id) {
    const sent = outgoing.get(id);
    if (!sent || sent.state === "delivered") return;
    sent.state = "delivered";
    io.to(sent.from).emit("message-status", { id, state: "delivered" });
  }
  function limitAttempts(map, key, max, windowMs) {
    const bucket = map.get(key);
    const attempts =
      bucket?.until > Date.now()
        ? bucket
        : { count: 0, until: Date.now() + windowMs };
    if (attempts.count >= max)
      fail(429, "Too many attempts. Try again in a few minutes.");
    attempts.count++;
    map.set(key, attempts);
  }
  // Create a paired guest device and tell the host dashboard.
  function pair(name) {
    activity();
    const token = secret(),
      device = id();
    devices[hash(token)] = { id: device, name, until: Date.now() + DAY };
    saveJSON(deviceFile, devices);
    io.to("host").emit("paired");
    return { token, device };
  }
  function allow(req) {
    const host = req.headers.host;
    const address = req.socket.localAddress?.replace("::ffff:", "");
    const allowed = [
      "127.0.0.1",
      "localhost",
      ...adapters().map((a) => a.address),
    ];
    const peer = req.socket.remoteAddress?.replace("::ffff:", "") || "";
    const localPeer =
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(
        peer,
      ) || peer === "::1";
    return (
      localPeer &&
      allowed.includes(address) &&
      allowed.some((a) => host === a + ":" + port) &&
      (!req.headers.origin || req.headers.origin === "http://" + host)
    );
  }
  function who(req, token) {
    if (
      token === hostToken &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress,
      ) &&
      /^(localhost|127\.0\.0\.1):/.test(req.headers.host)
    )
      return "host";
    if (typeof token === "string" && token.length === 43) {
      const device = devices[hash(token)];
      if (device && device.until > Date.now()) {
        if (device.until < Date.now() + DAY - 3600000) {
          device.until = Date.now() + DAY;
          saveJSON(deviceFile, devices);
        }
        seen.set(device.id, Date.now());
        return device.id;
      }
    }
    fail(401, "Session expired. Scan a fresh QR code.");
  }
  function deviceList() {
    return [
      { id: "host", name: hostName, online: true },
      ...Object.values(devices)
        .filter((d) => d.until > Date.now())
        .map((d) => ({
          id: d.id,
          name: d.name,
          online: live.has(d.id) || (seen.get(d.id) || 0) > Date.now() - 12000,
        })),
    ];
  }
  const web = createWebServer(
    options.webRoot || path.resolve("out"),
    allow,
    async (req, res, url) => {
      const p = url.pathname,
        m = req.method;
      if (p === "/api/config" && m === "GET")
        return json(res, {
          mode: "nearby",
          // "phone" when the Android app hosts: the screen then says phone, not laptop.
          ...(options.hostKind ? { hostKind: options.hostKind } : {}),
          remoteUrl: options.remoteUrl || "",
          chunkSize,
          maxChunkSize,
          maxSize,
        });
      if (p === "/api/join" && m === "POST") {
        const ip = req.socket.remoteAddress;
        const bucket = recent.get(ip);
        if (bucket?.until > Date.now() && bucket.count >= 20)
          fail(429, "Too many attempts. Try again in a minute.");
        const attempts =
          bucket?.until > Date.now()
            ? bucket
            : { count: 0, until: Date.now() + 60000 };
        attempts.count++;
        recent.set(ip, attempts);
        const body = await jsonBody(req);
        if (
          !invite ||
          invite.until <= Date.now() ||
          body.group !== group ||
          typeof body.token !== "string" ||
          hash(body.token) !== invite.digest
        )
          fail(403, "Invalid, used or expired invite. Ask for a new QR code.");
        const name =
          String(body.name || "Guest device")
            .trim()
            .slice(0, 48) || "Guest device";
        invite = null;
        return json(res, pair(name));
      }
      // A 6-digit code is guessable, so a code join waits for the host to allow it.
      if (p === "/api/join-code" && m === "POST") {
        limitAttempts(codeAttempts, req.socket.remoteAddress, 20, 600000);
        const body = await jsonBody(req);
        const code =
          typeof body.code === "string" ? body.code.replace(/\s/g, "") : "";
        if (
          !/^\d{6}$/.test(code) ||
          !invite ||
          invite.until <= Date.now() ||
          invite.codeUntil <= Date.now() ||
          code !== invite.code
        )
          fail(403, "Invalid or expired code. Ask for a new one.");
        // The code and its QR are single use from the moment the code is entered.
        invite = null;
        const name =
          String(body.name || "Guest device")
            .replace(/[\x00-\x1f\x7f]/g, "")
            .trim()
            .slice(0, 48) || "Guest device";
        const request = id(),
          ticket = secret();
        requests.set(request, {
          name,
          digest: hash(ticket),
          state: "pending",
          until: Date.now() + 60000,
        });
        io.to("host").emit("join-request", { id: request, name });
        return json(res, { request, ticket });
      }
      if (p === "/api/join-code/status" && m === "POST") {
        limitAttempts(statusAttempts, req.socket.remoteAddress, 300, 600000);
        const body = await jsonBody(req);
        const r =
          typeof body.request === "string"
            ? requests.get(body.request)
            : undefined;
        if (!r || r.until <= Date.now()) return json(res, { state: "expired" });
        if (typeof body.ticket !== "string" || hash(body.ticket) !== r.digest)
          fail(404, "Unknown request.");
        if (r.state === "pending") return json(res, { state: "pending" });
        // Hand the answer out once, so only one poll can receive the device token.
        requests.delete(body.request);
        return json(
          res,
          r.state === "approved"
            ? { state: "approved", ...pair(r.name) }
            : { state: "denied" },
        );
      }
      // Download and preview links can carry a cookie ticket instead of a bearer token, so the
      // browser can fetch them directly (a Save link, an <img> or a <video>).
      const download = /^\/api\/files\/([a-f0-9]{32})\/(download|preview)$/.exec(p);
      const bearer = req.headers.authorization?.replace(/^Bearer /, "");
      const grant = download && tickets.get(download[1]);
      const cookie = /\bqrfile=([A-Za-z0-9_-]{43})(?:;|$)/.exec(
        req.headers.cookie || "",
      )?.[1];
      const device =
        download &&
        cookie &&
        grant &&
        grant.until > Date.now() &&
        hash(cookie) === grant.digest
          ? grant.device
          : who(req, bearer);
      if (device !== "host") activity();
      if (p === "/api/state" && m === "GET") {
        return json(res, {
          device,
          devices: deviceList(),
          transfers: inbox.list(device),
          ...(device === "host"
            ? {
                adapters: adapters(),
                address: chooseAddress(),
                destination: inbox.destination,
                canPick: !!options.pickFolder,
              }
            : {}),
        });
      }
      if (p === "/api/invite" && m === "POST" && device === "host") {
        const body = await jsonBody(req);
        const address = body.address || chooseAddress();
        if (!adapters().some((a) => a.address === address))
          fail(
            409,
            "Connect to a private Wi-Fi network or turn on a hotspot, then refresh the network list.",
          );
        settings.address = address;
        saveJSON(settingsFile, settings);
        const token = secret(),
          now = Date.now();
        invite = {
          digest: hash(token),
          until: now + 600000,
          code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
          codeUntil: now + 300000,
        };
        const link =
          "http://" + address + ":" + port + "/#join=" + group + "." + token;
        return json(res, {
          url: link,
          qr: qrSvg(link),
          expires: invite.until,
          code: invite.code,
          codeExpires: invite.codeUntil,
        });
      }
      if (p === "/api/join-code/decide" && m === "POST" && device === "host") {
        const body = await jsonBody(req);
        const r =
          typeof body.request === "string"
            ? requests.get(body.request)
            : undefined;
        if (r && r.state === "pending" && r.until > Date.now()) {
          r.state = body.allow === true ? "approved" : "denied";
          r.until = Date.now() + 60000;
        }
        return json(res, { ok: true });
      }
      if (
        p === "/api/folder" &&
        m === "POST" &&
        device === "host" &&
        options.pickFolder
      ) {
        const folder = await options.pickFolder();
        if (folder) {
          inbox.destination = folder;
          settings.destination = folder;
          saveJSON(settingsFile, settings);
        }
        return json(res, { destination: inbox.destination });
      }
      if (p === "/api/messages" && m === "GET") {
        const list = messages.get(device) || [];
        // Reading the list counts as delivery for texts that arrived while this device was away.
        for (const x of list) if (x.to === device) delivered(x.id);
        return json(res, { messages: list });
      }
      if (p === "/api/messages" && m === "POST") {
        limitAttempts(messageAttempts, device, 60, 60000);
        const body = await jsonBody(req, 160 * 1024);
        const to = body.to;
        if (
          typeof to !== "string" ||
          to === device ||
          !deviceList().some((d) => d.id === to)
        )
          fail(400, "Choose a device to send the message to.");
        if (
          typeof body.text !== "string" ||
          !body.text.trim() ||
          body.text.length > MAX_TEXT
        )
          fail(400, "Messages can be up to 32,000 characters.");
        const message = {
          id: id(),
          from: device,
          fromName: deviceList().find((d) => d.id === device)?.name || "Device",
          to,
          text: body.text,
          secret: body.secret === true,
          at: Date.now(),
        };
        const sent = { ...message, state: "sent" };
        remember(device, sent);
        remember(to, message);
        outgoing.set(message.id, sent);
        io.to(to)
          .timeout(5000)
          .emit("message", message, (_error, answers) => {
            if (answers?.length) delivered(message.id);
          });
        return json(res, { message: sent }, 201);
      }
      if (p === "/api/messages/clear" && m === "POST") {
        messages.delete(device);
        return json(res, { ok: true });
      }
      if (p === "/api/files" && m === "POST") {
        const body = await jsonBody(req);
        // "*": every other device in the group, from one upload.
        if (body.recipient === "*") {
          const others = deviceList()
            .map((d) => d.id)
            .filter((id) => id !== device);
          if (!others.length) fail(404, "No other device has joined yet.");
          return json(res, await inbox.fanout(device, others, body), 201);
        }
        if (!deviceList().some((d) => d.id === body.recipient))
          fail(404, "Device is unavailable.");
        return json(res, await inbox.offer(device, body.recipient, body), 201);
      }
      const batch = /^\/api\/batches\/([0-9a-f-]{36})\/action$/.exec(p);
      if (batch) {
        if (m !== "POST") fail(405, "Method unavailable.");
        const body = await jsonBody(req);
        return json(res, { transfers: await inbox.batch(device, batch[1], body.action) });
      }
      const match =
        /^\/api\/files\/([a-f0-9]{32})\/(chunk|finish|verify|action|download|preview|ticket)$/.exec(
          p,
        );
      if (!match) fail(404, "Unknown endpoint.");
      const t = inbox.get(match[1], device),
        op = match[2];
      if (op === "ticket" && m === "POST") {
        if (
          !(t.recipient === device && t.state === "ready") &&
          !inbox.previewFile(t, device)
        )
          fail(403, "Receiver access required.");
        const ticket = secret(),
          path = "/api/files/" + t.id + "/download";
        tickets.set(t.id, {
          device,
          digest: hash(ticket),
          until: Date.now() + DAY,
        });
        res.setHeader(
          "set-cookie",
          "qrfile=" +
            ticket +
            "; HttpOnly; SameSite=Strict; Path=/api/files/" +
            t.id +
            "/" +
            "; Max-Age=86400",
        );
        return json(res, { path });
      }
      if (op === "chunk" && m === "PUT") {
        if (req.headers["content-type"] !== "application/octet-stream")
          fail(415, "Expected binary data.");
        return json(
          res,
          await inbox.chunk(
            t,
            device,
            Number(url.searchParams.get("offset") ?? NaN),
            Number(req.headers["content-length"]),
            req,
            req.headers["x-velora-sha256"],
          ),
        );
      }
      if (op === "download" && ["HEAD", "GET"].includes(m))
        return inbox.download(t, device, req, res);
      if (op === "preview" && ["HEAD", "GET"].includes(m))
        return inbox.preview(t, device, req, res);
      if (m !== "POST") fail(405, "Method unavailable.");
      const body = await jsonBody(req);
      if (op === "action")
        return json(res, await inbox.action(t, device, body.action));
      if (op === "finish")
        return json(res, await inbox.finish(t, device, body.sha256));
      if (op === "verify")
        return json(res, await inbox.verify(t, device, body.sha256));
      fail(404, "Unknown operation.");
    },
  );
  const io = new Server(web, {
    serveClient: false,
    maxHttpBufferSize: 8192,
    allowRequest: (req, cb) => cb(null, allow(req)),
  });
  io.use((socket, next) => {
    try {
      socket.data.device = who(socket.request, socket.handshake.auth.token);
      next();
    } catch {
      next(Error("Pair again."));
    }
  });
  io.on("connection", (s) => {
    const d = s.data.device;
    s.join(d);
    live.set(d, (live.get(d) || 0) + 1);
    io.emit("devices");
    s.on("disconnect", () => {
      const n = live.get(d) - 1;
      if (n) live.set(d, n);
      else live.delete(d);
      io.emit("devices");
    });
  });
  port =
    options.listen === false
      ? options.port || 4242
      : await listen(web, options.port ?? 4242, options.bind || "0.0.0.0");
  function prune() {
    inbox.prune();
    for (const [k, v] of tickets) if (v.until < Date.now()) tickets.delete(k);
    for (const map of [recent, codeAttempts, statusAttempts, requests, messageAttempts])
      for (const [k, v] of map) if (v.until < Date.now()) map.delete(k);
    const oldest = Date.now() - MESSAGE_TTL;
    for (const [k, list] of messages) {
      const kept = list.filter((x) => x.at > oldest);
      if (kept.length) messages.set(k, kept);
      else messages.delete(k);
    }
    for (const [k, v] of outgoing) if (v.at <= oldest) outgoing.delete(k);
    let devicesChanged = false;
    for (const [k, v] of Object.entries(devices))
      if (v.until < Date.now()) {
        delete devices[k];
        seen.delete(v.id);
        devicesChanged = true;
        io.in(v.id).disconnectSockets();
      }
    if (devicesChanged) saveJSON(deviceFile, devices);
  }
  const cleanup = setInterval(() => {
    try {
      prune();
    } catch (error) {
      console.error("Could not clean up expired transfers:", error.message);
    }
  }, 60000);
  cleanup.unref();
  return {
    port,
    web,
    hostToken,
    hostUrl: "http://127.0.0.1:" + port + "/#host=" + hostToken,
    close: () => {
      clearInterval(cleanup);
      return new Promise((r) => io.close(r));
    },
  };
}
