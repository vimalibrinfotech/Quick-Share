import { WebSocketServer } from "ws";

// The "pipe" carries file blocks between the two devices of a room over plain WebSockets.
// When WebRTC can only connect through the TURN relay, its single SCTP association slows to a
// crawl on long, lossy routes; TCP through this service is many times faster on the same path.
// Blocks are encrypted end to end by the browsers with a key this service never sees, and
// nothing is stored: each message is handed straight to the partner.

// One 1 MiB block plus its header, IV and authentication tag.
export const PIPE_FRAME = 1024 * 1024 + 64;
// Stop reading from a sender once this much waits for its partner; resume below LOW.
const HIGH = 4 * 1024 * 1024,
  LOW = 1024 * 1024;
const AUTH_MS = 5000,
  BEAT_MS = 30000,
  LIFETIME_MS = 86400000;

export function attachPipe(web, { auth, allowed }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: PIPE_FRAME,
    perMessageDeflate: false,
  });
  // room -> { owner, guest }: only the two devices of one room are ever connected.
  const rooms = new Map();
  const partnerOf = (ws) =>
    rooms.get(ws.me.room)?.[ws.me.role === "owner" ? "guest" : "owner"];

  web.on("upgrade", (req, socket, head) => {
    const path = req.url.split("?")[0];
    // Socket.IO answers its own upgrades.
    if (path.startsWith("/socket.io/")) return;
    if (path !== "/api/pipe" || !allowed(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, welcome);
  });

  function welcome(ws) {
    ws.alive = true;
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", () => {});
    const signIn = setTimeout(() => ws.close(4001, "Sign in first."), AUTH_MS);
    const lifetime = setTimeout(() => ws.close(4002, "Session ended."), LIFETIME_MS);
    let state = "new";
    ws.on("close", () => {
      clearTimeout(signIn);
      clearTimeout(lifetime);
    });
    ws.on("message", async (data, binary) => {
      if (state === "ready") {
        if (binary) forward(ws, data);
        return;
      }
      // The first message must be the room token; it never travels in the URL.
      if (state !== "new" || binary) return ws.close(4001, "Sign in first.");
      state = "checking";
      try {
        ws.me = await auth(JSON.parse(data.toString()).token);
      } catch {
        return ws.close(4003, "Link session expired.");
      }
      clearTimeout(signIn);
      if (ws.readyState !== ws.OPEN) return;
      state = "ready";
      join(ws);
    });
  }

  function join(ws) {
    const { room, role } = ws.me;
    const pair = rooms.get(room) || {};
    rooms.set(room, pair);
    const old = pair[role];
    pair[role] = ws;
    ws.queued = 0;
    // A reconnecting device replaces its earlier socket.
    old?.close(4000, "Replaced by a newer connection.");
    const other = partnerOf(ws);
    // The partner may have been paused while writing to the replaced socket.
    other?.resume();
    if (other) {
      other.send('{"type":"paired"}');
      ws.send('{"type":"paired"}');
    }
    ws.on("close", () => {
      if (pair[role] !== ws) return;
      delete pair[role];
      const partner = partnerOf(ws);
      if (!partner) return rooms.delete(room);
      partner.resume();
      partner.send('{"type":"unpaired"}');
    });
  }

  function forward(from, data) {
    const to = partnerOf(from);
    // Without a partner the block is dropped; the sender's receipts make it send again.
    if (!to || to.readyState !== to.OPEN) return;
    to.queued += data.length;
    if (to.queued > HIGH) from.pause();
    to.send(data, { binary: true }, () => {
      to.queued -= data.length;
      if (to.queued < LOW && partnerOf(to) === from) from.resume();
    });
  }

  // Drop sockets whose network went away without closing them.
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, BEAT_MS);
  beat.unref();

  return {
    close() {
      clearInterval(beat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
