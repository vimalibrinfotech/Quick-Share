import { removeTemp, trackTemp } from "./storage";
import { io, type Socket } from "socket.io-client";
import { KEEP, validMessage, type Message } from "./messages";
import {
  checksum,
  describe,
  request,
  uuid,
  type Batch,
  type Transfer,
  type Invite,
  type JoinRequest,
} from "./client";
import { uniqueName, validBatch } from "./batches";
import { validThumb } from "./thumb";

type Room = Partial<Invite> & {
  token: string;
  role: "owner" | "guest";
  // Set once the two devices have connected: the invite is used up from then on.
  joined?: boolean;
};
type Signal = {
  type: "offer" | "answer" | "candidate";
  sdp?: string;
  candidate?: RTCIceCandidateInit;
  // Names the offer a signal belongs to, so answers and candidates from an abandoned attempt are ignored.
  id?: string;
};
type Notice = (items: Transfer[], peer: boolean, route: string) => void;
const BLOCK = 1024 * 1024;
// Blocks sent ahead of the receiver's acknowledgement. The receiver closes the channel past
// 4 blocks of unprocessed data, so 3 keeps a margin even for tabs still running older code.
const WINDOW = 3;
// The sender waits once this much is queued in the browser, until it falls to LOW_WATER.
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
// A connection attempt that has not opened by then is dropped and tried again.
const CONNECT_MS = 20_000;
// Blocks in flight on the server pipe, whose receipts take a longer round trip.
const PIPE_WINDOW = 8;
// A pipe frame: [16 B transfer id][8 B offset][12 B IV][AES-GCM ciphertext + 16 B tag].
const PIPE_HEAD = 24,
  PIPE_IV = 12,
  PIPE_TAG = 16;
// The receiver closes a pipe that queues more than this unprocessed.
const PIPE_QUEUE = 16 * BLOCK;
// Blocks that get no receipt for this long are sent again.
const RECEIPT_MS = 20_000;
// "always" uses the pipe even on direct routes and "never" disables it: a test and diagnostic switch.
function pipeMode() {
  try {
    return typeof localStorage === "undefined"
      ? ""
      : localStorage.getItem("velora-pipe") || "";
  } catch {
    return "";
  }
}
const uuidBytes = (id: string) =>
  Uint8Array.from(id.replace(/-/g, "").match(/../g)!, (h) => parseInt(h, 16));
const uuidText = (b: Uint8Array) => {
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
};
// Verification gives up after this long without progress, then retries over a fresh connection.
const STALL_MS = 30_000;
const storageKey = (room: Room) =>
  "velora-transfers-" + room.token.slice(0, 20);
const messageKey = (room: Room) => "velora-messages-" + room.token.slice(0, 20);
// Batches this device accepted as a whole: files of theirs that arrive later start at once.
const batchKey = (room: Room) => "velora-batches-" + room.token.slice(0, 20);
async function fileHandle(id: string) {
  return (await navigator.storage.getDirectory()).getFileHandle("velora-" + id);
}
type Picker = {
  showSaveFilePicker?: (o: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  showDirectoryPicker?: (o: { mode: "readwrite"; id?: string }) => Promise<FileSystemDirectoryHandle>;
};
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
// Starts a browser download of a file. Several in a row need the page's "multiple downloads"
// permission, which browsers ask for once.
function download(file: Blob, name: string) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(file);
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// A name in `dir` that no file there uses yet.
async function freeName(dir: FileSystemDirectoryHandle, name: string, taken: Set<string>) {
  for (;;) {
    const candidate = uniqueName(name, taken);
    try {
      await dir.getFileHandle(candidate);
    } catch (e) {
      const problem = (e as DOMException).name;
      if (problem === "NotFoundError") return candidate;
      if (problem !== "TypeMismatchError") throw e;
    }
  }
}

// Resolves when the channel's send queue falls to its low-water mark. Waiting on the event, not
// a short timer, matters in background tabs, where browsers run timers about once a second.
// The fallback timer covers a channel that closes without firing the event.
function drained(c: RTCDataChannel) {
  return new Promise<void>((ok) => {
    const done = () => {
      clearTimeout(timer);
      c.removeEventListener("bufferedamountlow", done);
      ok();
    };
    const timer = setTimeout(done, 1000);
    c.addEventListener("bufferedamountlow", done);
  });
}

class Disk {
  worker = new Worker("/sink.js");
  private last = Promise.resolve<unknown>(null);
  call(op: string, data: Record<string, unknown> = {}): Promise<number> {
    const result = this.last.then(() => this.perform(op, data));
    this.last = result.catch(() => {});
    return result;
  }
  private perform(op: string, data: Record<string, unknown>): Promise<number> {
    return new Promise((ok, no) => {
      this.worker.onmessage = (e) =>
        e.data.error ? no(Error(e.data.error)) : ok(e.data.offset);
      this.worker.onerror = () => no(Error("Disk worker stopped."));
      this.worker.postMessage(
        { op, ...data },
        data.bytes instanceof ArrayBuffer ? [data.bytes] : [],
      );
    });
  }
  async close() {
    try {
      await this.call("close");
    } finally {
      this.worker.terminate();
    }
  }
}
export class Remote {
  socket: Socket;
  pc?: RTCPeerConnection;
  channel?: RTCDataChannel;
  route = "Internet";
  items = new Map<string, Transfer>();
  sources = new Map<string, File>();
  private sink?: { id: string; disk: Disk };
  private block?: {
    id: string;
    offset: number;
    data: Uint8Array;
    filled: number;
  };
  private touched = 0;
  private closing?: Promise<void>;
  private busy = false;
  private making = false;
  private generation = 0;
  private signalChain = Promise.resolve();
  private pendingIce: RTCIceCandidateInit[] = [];
  private closed = false;
  private recovering = false;
  private retry?: ReturnType<typeof setTimeout>;
  // Blocks sent but not yet acknowledged: `next` is the next offset to send, `ends` the
  // acknowledgements still expected, and `stale` marks a flight the receiver stopped accepting.
  private flight?: {
    id: string;
    next: number;
    ends: number[];
    stale: boolean;
    // Which path carries this flight's blocks.
    via: "pipe" | "channel";
    finishing?: boolean;
  };
  private stall?: ReturnType<typeof setTimeout>;
  // Messages from the DataChannel and the pipe are handled one at a time, in arrival order.
  private inbox = Promise.resolve();
  // The server pipe: file blocks over a WebSocket when WebRTC only connects through the relay.
  private pipe?: WebSocket;
  private pipeReady = false;
  private pipeWanted = false;
  private pipeQueued = 0;
  private pipeTimer?: ReturnType<typeof setTimeout>;
  // End-to-end key for pipe blocks. The owner makes one per connection and sends it over the
  // DataChannel, so the server that carries the blocks never sees it.
  private key?: CryptoKey;
  // The route WebRTC reported, shown while the pipe is not in use.
  private path = "Internet";
  private offerId?: string;
  private offeredAt = 0;
  private socketDown = false;
  private onVisible = () => {
    if (document.visibilityState !== "visible" || this.closed) return;
    // Back from a locked screen: ask for a connection now instead of waiting for a retry.
    if (this.socket.connected && !this.pc) this.socket.emit("ready");
  };
  // Texts between the two devices. Kept in this tab's session storage only, so a reloaded or
  // discarded tab still shows a code that just arrived.
  messages: Message[] = [];
  constructor(
    public room: Room,
    private notify: Notice,
    private error: (s: string) => void,
    onJoinRequest?: (r: JoinRequest) => void,
    private onMessages?: (list: Message[], incoming?: Message) => void,
  ) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(messageKey(room)) || "[]");
      if (Array.isArray(saved)) this.messages = saved.filter(validMessage);
    } catch {}
    try {
      for (const t of JSON.parse(
        sessionStorage.getItem(storageKey(room)) || "[]",
      ))
        this.items.set(t.id, t);
    } catch {}
    try {
      const saved = JSON.parse(sessionStorage.getItem(batchKey(room)) || "[]");
      if (Array.isArray(saved))
        for (const id of saved) if (typeof id === "string") this.accepted.add(id);
    } catch {}
    this.socket = io({
      auth: { token: room.token },
      transports: ["websocket"],
      autoConnect: false,
      reconnectionDelayMax: 2000,
    });
    this.socket.on("connect", () => {
      if (this.socketDown) {
        this.socketDown = false;
        this.error("");
      }
      this.socket.emit("ready");
    });
    this.socket.on("peer", () => {
      if (room.role === "owner") {
        // The guest is back but our last offer never reached it (it was offline): start over,
        // or both sides wait for each other forever.
        if (
          this.pc &&
          !this.online &&
          !this.making &&
          Date.now() - this.offeredAt > 3000
        )
          this.reset();
        void this.offerConnection().catch((e) => this.error(describe(e)));
      } else if (!this.pc) this.socket.emit("ready");
    });
    this.socket.on("signal", (s: Signal) => {
      this.signalChain = this.signalChain
        .then(() => this.signal(s))
        .catch((e) => this.error(describe(e)));
    });
    this.socket.on("join-request", (r: JoinRequest) => {
      if (
        room.role === "owner" &&
        /^[a-f0-9]{32}$/.test(r?.id) &&
        typeof r.name === "string"
      )
        onJoinRequest?.({ id: r.id, name: r.name.slice(0, 40) });
    });
    this.socket.on("connect_error", (e) => {
      // While Socket.IO keeps retrying, a raw "websocket error" means nothing to people.
      if (this.socket.active) {
        this.socketDown = true;
        this.error("Connection lost. Reconnecting…");
      } else this.error(e.message);
    });
    this.socket.on("left", () => {
      // An offer sent now would go to an empty room and be lost.
      clearTimeout(this.retry);
      this.reset();
    });
    this.socket.on("disconnect", () => this.reset());
    this.socket.connect();
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.onVisible);
    this.publish();
  }
  get online() {
    return this.channel?.readyState === "open";
  }
  // Answer a device that entered this room's join code.
  decide(id: string, allow: boolean) {
    this.socket.emit("join-decision", { id, allow });
  }
  private publish() {
    const list = [...this.items.values()].sort((a, b) => b.created - a.created);
    // Thumbnails stay out of storage: many photos would fill its small quota. A sender that
    // offers again after a reload brings them back.
    sessionStorage.setItem(
      storageKey(this.room),
      JSON.stringify(list.map(({ thumb: _thumb, ...rest }) => rest)),
    );
    this.notify(list, !!this.online, this.route);
  }
  private post(data: unknown) {
    if (this.online) this.channel!.send(JSON.stringify(data));
  }
  private get peer() {
    return this.room.role === "owner" ? "guest" : "owner";
  }
  private saveMessages(incoming?: Message) {
    this.messages = this.messages.slice(-KEEP);
    sessionStorage.setItem(messageKey(this.room), JSON.stringify(this.messages));
    this.onMessages?.([...this.messages], incoming);
  }
  // Sends a text now, or as soon as the other device is connected again. The receiver ignores
  // copies it already has, so sending again after a reconnect is safe.
  sendMessage(text: string, secret = false) {
    const m: Message = {
      id: uuid(),
      from: this.room.role,
      to: this.peer,
      text,
      secret,
      at: Date.now(),
      state: "sending",
    };
    if (!validMessage(m)) throw Error("Messages can be up to 32,000 characters.");
    this.messages.push(m);
    this.deliver(m);
    this.saveMessages();
    return m;
  }
  retryMessage(id: string) {
    const m = this.messages.find((x) => x.id === id && x.from === this.room.role);
    if (!m || m.state === "delivered") return;
    m.state = "sending";
    this.deliver(m);
    this.saveMessages();
  }
  clearMessages() {
    this.messages = [];
    this.saveMessages();
  }
  private deliver(m: Message) {
    if (!this.online) return;
    const { state: _state, ...message } = m;
    this.post({ op: "message", message });
    if (m.state === "sending") m.state = "sent";
  }
  private sendStatus(t: Transfer, ackFor?: number) {
    this.post({
      op: "status", id: t.id, state: t.state, offset: t.offset,
      sha256: t.sha256, ackFor,
      ...(t.state === "verified" ? { startedAt: t.startedAt, completedAt: t.completedAt } : {}),
    });
  }
  private async connect() {
    const version = this.generation;
    const config = await request<RTCConfiguration>(
      "/api/ice",
      this.room.token,
      {},
    );
    if (this.closed || version !== this.generation)
      throw Error("Connection changed.");
    const pc = new RTCPeerConnection(config);
    this.pc = pc;
    const id = this.offerId;
    pc.onicecandidate = (e) => {
      if (e.candidate)
        this.socket.emit("signal", {
          type: "candidate",
          candidate: e.candidate.toJSON(),
          id,
        });
    };
    setTimeout(() => {
      if (this.pc === pc && !this.online && !this.closed) {
        this.reset();
        this.schedule();
      }
    }, CONNECT_MS);
    pc.ondatachannel = (e) => this.attach(e.channel);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" && this.pc === pc) {
        this.reset();
        this.schedule();
      }
    };
    return pc;
  }
  private schedule() {
    clearTimeout(this.retry);
    if (!this.closed)
      this.retry = setTimeout(() => {
        if (this.room.role === "owner")
          void this.offerConnection().catch((e) => this.error(describe(e)));
        else this.socket.emit("ready");
      }, 1200);
  }
  private async offerConnection() {
    if (this.pc || this.making || this.closed) return;
    this.making = true;
    try {
      this.offerId = uuid();
      const pc = await this.connect();
      this.attach(pc.createDataChannel("files", { ordered: true }));
      await pc.setLocalDescription(await pc.createOffer());
      this.offeredAt = Date.now();
      this.socket.emit("signal", {
        ...pc.localDescription?.toJSON(),
        id: this.offerId,
      });
    } finally {
      this.making = false;
    }
  }
  private async signal(s: Signal) {
    // Signals without an id come from a tab still running older code.
    const current = !s.id || s.id === this.offerId;
    if (s.type === "candidate") {
      if (s.candidate && current) {
        if (this.pc?.remoteDescription)
          await this.pc.addIceCandidate(s.candidate);
        else this.pendingIce.push(s.candidate);
      }
      return;
    }
    if (s.type === "offer" && this.room.role === "guest") {
      if (this.pc) this.reset();
      this.offerId = s.id;
      const pc = await this.connect();
      await pc.setRemoteDescription({ type: "offer", sdp: s.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      this.socket.emit("signal", { ...pc.localDescription?.toJSON(), id: s.id });
    } else if (
      s.type === "answer" &&
      this.room.role === "owner" &&
      current &&
      this.pc?.signalingState === "have-local-offer"
    )
      await this.pc.setRemoteDescription({ type: "answer", sdp: s.sdp });
    if (this.pc?.remoteDescription)
      for (const candidate of this.pendingIce.splice(0))
        await this.pc.addIceCandidate(candidate);
  }
  private attach(channel: RTCDataChannel) {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW_WATER;
    let queued = 0;
    channel.onopen = async () => {
      this.publish();
      if (this.room.role === "owner") await this.shareKey();
      for (const t of this.items.values())
        if (t.sender === this.room.role) this.post({ op: "offer", item: t });
      // Texts the other device has not confirmed yet go again; it drops duplicates.
      let resent = false;
      for (const m of this.messages)
        if (m.from === this.room.role && m.state !== "delivered") {
          m.state = "sending";
          this.deliver(m);
          resent = true;
        }
      if (resent) this.saveMessages();
      const relayed = await this.detectRoute(channel);
      // A relayed route is slow on long paths: carry file blocks over the server pipe instead.
      // Either side may be the one that sees the relay, so it tells the other to open its end.
      const mode = pipeMode();
      if (this.channel === channel && mode !== "never" && (relayed || mode === "always")) {
        this.wantPipe();
        this.post({ op: "pipe" });
      }
    };
    channel.onclose = () => {
      if (this.channel === channel && !this.closed) {
        this.reset();
        this.schedule();
      }
    };
    channel.onmessage = (e) => {
      const bytes =
        typeof e.data === "string" ? e.data.length : e.data.byteLength;
      queued += bytes;
      if (queued > 4 * BLOCK) {
        channel.close();
        return;
      }
      this.inbox = this.inbox
        .then(async () => {
          if (this.channel === channel) await this.message(e.data);
        })
        .catch((e) => {
          this.error(describe(e));
          channel.close();
        })
        .finally(() => {
          queued -= bytes;
        });
    };
  }
  private async disk(t: Transfer) {
    if (this.sink?.id !== t.id) {
      if (this.sink) await this.sink.disk.close();
      const disk = new Disk();
      try {
        t.offset = await disk.call("open", { id: t.id });
        await trackTemp(t.id);
        this.sink = { id: t.id, disk };
        this.touched = Date.now();
      } catch (e) {
        disk.worker.terminate();
        this.sink = undefined;
        throw e;
      }
    }
    return this.sink!.disk;
  }
  private async message(raw: string | ArrayBuffer) {
    if (typeof raw !== "string") {
      const b = this.block;
      if (!b || b.filled + raw.byteLength > b.data.length)
        throw Error("Unexpected file frame.");
      b.data.set(new Uint8Array(raw), b.filled);
      b.filled += raw.byteLength;
      if (b.filled === b.data.length) {
        this.block = undefined;
        await this.land(this.items.get(b.id)!, b.offset, b.data.buffer as ArrayBuffer);
      }
      return;
    }
    // Room for a 32,000-character text after JSON escaping.
    if (raw.length > 200_000) throw Error("Invalid control frame.");
    const m = JSON.parse(raw);
    if (m.op === "pipe") {
      if (pipeMode() !== "never") this.wantPipe();
      return;
    }
    if (m.op === "pipe-key") {
      if (this.room.role !== "guest" || typeof m.key !== "string")
        throw Error("Invalid key.");
      const raw = Uint8Array.from(atob(m.key), (c) => c.charCodeAt(0));
      if (raw.length !== 32) throw Error("Invalid key.");
      this.key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
      this.openPipe();
      return;
    }
    if (m.op === "offer") {
      const p = m.item as Transfer;
      if (
        !p ||
        !/^[a-f0-9-]{36}$/.test(p.id) ||
        !Number.isSafeInteger(p.size) ||
        p.size < 0 ||
        p.size > 20 * 1024 ** 3 ||
        typeof p.name !== "string" ||
        p.name.length > 512 ||
        typeof p.expected !== "string" ||
        !/^[0-9a-f]{64}$/.test(p.expected) ||
        (p.batch !== undefined && !validBatch(p.batch))
      )
        throw Error("Invalid file offer.");
      let t = this.items.get(p.id);
      const fresh = !t;
      if (!t) {
        if (this.items.size >= 1000)
          throw Error("Transfer history is full. Start a new link.");
        t = {
          ...p,
          batch: p.batch && validBatch(p.batch)!,
          thumb: validThumb(p.thumb),
          name: p.name.replace(/[\\/\x00-\x1f]/g, "_"),
          sender: this.room.role === "owner" ? "guest" : "owner",
          recipient: this.room.role,
          created: Date.now(),
          updated: Date.now(),
          startedAt: undefined,
          completedAt: undefined,
          state: "offered",
          sha256: null,
          offset: 0,
        };
        this.items.set(t.id, t);
      }
      if (
        t.recipient !== this.room.role ||
        t.expected !== p.expected ||
        t.size !== p.size
      )
        throw Error("Conflicting offer.");
      // After a reload the offer comes again: it brings the thumbnail back.
      if (!t.thumb) t.thumb = validThumb(p.thumb);
      if (t.state === "active" || t.state === "paused") await this.disk(t);
      // A file of a batch accepted as a whole starts without asking again.
      if (fresh && t.batch && this.accepted.has(t.batch.id))
        await this.ensureSpace(t.size).then(
          () => this.begin(t!),
          (e) => this.error(describe(e)),
        );
      this.sendStatus(t);
      this.publish();
      return;
    }
    if (m.op === "message") {
      const message = m.message;
      if (
        !validMessage(message) ||
        message.from !== this.peer ||
        message.to !== this.room.role
      )
        throw Error("Invalid message.");
      this.post({ op: "message-ack", id: message.id });
      if (this.messages.some((x) => x.id === message.id)) return;
      const incoming: Message = {
        id: message.id,
        from: message.from,
        to: message.to,
        text: message.text,
        secret: message.secret,
        at: message.at,
      };
      // Arrival order: the two devices' clocks may disagree.
      this.messages.push(incoming);
      this.saveMessages(incoming);
      return;
    }
    if (m.op === "message-ack") {
      const mine = this.messages.find(
        (x) => x.id === m.id && x.from === this.room.role,
      );
      if (mine && mine.state !== "delivered") {
        mine.state = "delivered";
        this.saveMessages();
      }
      return;
    }
    const t = this.items.get(m.id);
    if (!t) return;
    if (m.op === "status" && t.sender === this.room.role) {
      if (
        ![
          "offered",
          "active",
          "paused",
          "cancelled",
          "verified",
          "failed",
        ].includes(m.state) ||
        !Number.isSafeInteger(m.offset) ||
        m.offset < 0 ||
        m.offset > t.size ||
        (m.state === "verified" && (m.offset !== t.size || m.sha256 !== t.expected))
      )
        throw Error("Invalid receipt.");
      t.state = m.state;
      if (t.state === "verified") {
        t.sha256 = m.sha256;
        if (Number.isSafeInteger(m.completedAt) && m.completedAt >= 0 && m.completedAt <= 8.64e15) {
          t.completedAt = m.completedAt;
          if (Number.isSafeInteger(m.startedAt) && m.startedAt >= 0 && m.startedAt <= m.completedAt)
            t.startedAt = m.startedAt;
        }
        this.sources.delete(t.id);
      }
      t.offset = m.offset;
      const f = this.flight;
      if (f?.id === t.id) {
        if (["verified", "failed", "cancelled"].includes(t.state))
          this.flight = undefined;
        else if (Number.isSafeInteger(m.ackFor)) {
          const at = f.ends.indexOf(m.ackFor);
          if (at >= 0) f.ends.splice(0, at + 1);
          // The receiver skipped this block, so it skips the rest of the flight too.
          if (m.offset !== m.ackFor) f.stale = true;
        }
      }
      this.publish();
      void this.pump();
      return;
    }
    if (
      m.op === "action" &&
      t.recipient === this.room.role &&
      ["cancel", "pause", "resume"].includes(m.action)
    ) {
      await this.action(t, m.action);
      return;
    }
    if (
      m.op === "block" &&
      t.recipient === this.room.role &&
      ["active", "paused", "cancelled"].includes(t.state)
    ) {
      if (
        this.block ||
        !Number.isSafeInteger(m.length) ||
        m.length < 1 ||
        m.length > BLOCK ||
        !Number.isSafeInteger(m.offset) ||
        m.offset < 0 ||
        m.offset + m.length > t.size
      )
        throw Error("Invalid block offset.");
      this.block = {
        id: t.id,
        offset: m.offset,
        data: new Uint8Array(m.length),
        filled: 0,
      };
      return;
    }
    if (
      m.op === "finish" &&
      t.recipient === this.room.role &&
      t.state !== "active"
    ) {
      this.sendStatus(t, t.size);
      return;
    }
    if (
      m.op === "finish" &&
      t.recipient === this.room.role &&
      t.state === "active" &&
      t.offset === t.size
    ) {
      const sink = await this.disk(t);
      // Detach first: if closing fails, the next attempt must open a new worker, not reuse a terminated one.
      this.sink = undefined;
      const digest = await this.verify(t, sink);
      t.state = digest === t.expected ? "verified" : "failed";
      t.sha256 = digest;
      if (t.state === "verified") t.completedAt = Date.now();
      if (this.recovering) {
        this.recovering = false;
        this.error("");
      }
      this.sendStatus(t);
      this.publish();
    }
  }
  // Writes a received block if it continues the file, then acknowledges it either way.
  // Blocks sent before a pause or a reconnect can arrive late, and the two paths can overtake
  // each other: a block that does not start at the confirmed offset is skipped, and the sender
  // sees the unchanged offset in the receipt and sends again from there.
  private async land(t: Transfer, offset: number, bytes: ArrayBuffer) {
    const end = offset + bytes.byteLength;
    if (t.state === "active" && offset === t.offset) {
      const disk = await this.disk(t);
      // Transferring the buffer to the disk worker detaches it on this thread.
      t.offset = await disk.call("write", { bytes, offset });
      if (Date.now() - this.touched > 300000) {
        await trackTemp(t.id);
        this.touched = Date.now();
      }
    }
    this.sendStatus(t, end);
    this.publish();
  }
  private async shareKey() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    this.post({ op: "pipe-key", key: btoa(String.fromCharCode(...raw)) });
    this.key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  }
  // Reports whether WebRTC connected through the TURN relay. Right after the channel opens, a
  // browser may not list the selected candidate pair yet, so look again for a few seconds.
  private async detectRoute(channel: RTCDataChannel) {
    for (let i = 0; i < 10 && this.pc && this.channel === channel; i++) {
      const stats = await this.pc.getStats().catch(() => undefined);
      let pair: RTCIceCandidatePairStats | undefined;
      stats?.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId)
          pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair)
        stats?.forEach((r) => {
          if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated)
            pair = r;
        });
      if (pair) {
        const relayed = [pair.localCandidateId, pair.remoteCandidateId].some(
          (key) => stats!.get(key)?.candidateType === "relay",
        );
        this.path = relayed ? "Encrypted relay" : "Direct internet";
        this.showRoute();
        return relayed;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }
  private showRoute() {
    this.route = this.pipeReady ? "Fast relay" : this.path;
    this.publish();
  }
  private wantPipe() {
    this.pipeWanted = true;
    this.openPipe();
  }
  private openPipe() {
    // The guest waits for the owner's key, so a paired pipe always has keys on both sides.
    if (
      !this.pipeWanted ||
      !this.key ||
      this.pipe ||
      this.closed ||
      typeof WebSocket === "undefined"
    )
      return;
    clearTimeout(this.pipeTimer);
    const url = new URL("/api/pipe", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url.href);
    ws.binaryType = "arraybuffer";
    this.pipe = ws;
    this.pipeQueued = 0;
    // The token goes in the first message, never in the URL.
    ws.onopen = () => ws.send(JSON.stringify({ token: this.room.token }));
    ws.onmessage = (e) => {
      if (this.pipe !== ws) return;
      if (typeof e.data === "string") {
        let type = "";
        try {
          type = JSON.parse(e.data).type;
        } catch {}
        if (type === "paired" || type === "unpaired") {
          this.pipeReady = type === "paired";
          this.showRoute();
          void this.pump();
        }
        return;
      }
      const data = e.data as ArrayBuffer;
      this.pipeQueued += data.byteLength;
      if (this.pipeQueued > PIPE_QUEUE) {
        this.dropPipe();
        return;
      }
      this.inbox = this.inbox
        .then(async () => {
          if (this.pipe === ws) await this.pipeBlock(data);
        })
        .catch((e) => this.error(describe(e)))
        .finally(() => {
          this.pipeQueued -= data.byteLength;
        });
    };
    ws.onclose = () => {
      if (this.pipe !== ws) return;
      this.pipe = undefined;
      this.pipeReady = false;
      this.showRoute();
      void this.pump();
      if (this.pipeWanted && !this.closed)
        this.pipeTimer = setTimeout(() => this.openPipe(), 2000);
    };
  }
  // Stops using the pipe for this connection: file blocks go over the DataChannel again.
  private dropPipe() {
    this.pipeWanted = false;
    clearTimeout(this.pipeTimer);
    const ws = this.pipe;
    this.pipe = undefined;
    this.pipeReady = false;
    ws?.close();
    if (!this.closed) this.showRoute();
  }
  private async sendPipe(ws: WebSocket, t: Transfer, offset: number, data: ArrayBuffer) {
    const head = new Uint8Array(PIPE_HEAD);
    head.set(uuidBytes(t.id));
    const view = new DataView(head.buffer);
    view.setUint32(16, Math.floor(offset / 2 ** 32));
    view.setUint32(20, offset >>> 0);
    const iv = crypto.getRandomValues(new Uint8Array(PIPE_IV));
    // The header is authenticated, so a block cannot be moved to another file or offset.
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: head },
      this.key!,
      data,
    );
    const frame = new Uint8Array(PIPE_HEAD + PIPE_IV + sealed.byteLength);
    frame.set(head);
    frame.set(iv, PIPE_HEAD);
    frame.set(new Uint8Array(sealed), PIPE_HEAD + PIPE_IV);
    if (this.pipe === ws && ws.readyState === 1) ws.send(frame);
  }
  private async pipeBlock(data: ArrayBuffer) {
    const length = data.byteLength - PIPE_HEAD - PIPE_IV - PIPE_TAG;
    if (length < 1 || length > BLOCK || !this.key) return;
    const head = new Uint8Array(data, 0, PIPE_HEAD);
    const view = new DataView(data);
    const offset = view.getUint32(16) * 2 ** 32 + view.getUint32(20);
    const t = this.items.get(uuidText(head.subarray(0, 16)));
    if (
      !t ||
      t.recipient !== this.room.role ||
      !["active", "paused", "cancelled"].includes(t.state) ||
      offset + length > t.size
    )
      return;
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: new Uint8Array(data, PIPE_HEAD, PIPE_IV),
          additionalData: head,
        },
        this.key,
        new Uint8Array(data, PIPE_HEAD + PIPE_IV),
      );
    } catch {
      // Altered or foreign data: stop trusting the pipe and use the DataChannel.
      this.dropPipe();
      return;
    }
    await this.land(t, offset, plain);
  }
  // Blocks that get no receipt (a pipe that lost them, for instance) would stall the flight
  // forever: after RECEIPT_MS without progress, start again from the confirmed offset.
  private watchReceipts() {
    clearTimeout(this.stall);
    const f = this.flight;
    if (!f || f.finishing || !f.ends.length) return;
    const waiting = f.ends[0];
    this.stall = setTimeout(() => {
      if (this.flight === f && f.ends[0] === waiting) {
        this.flight = undefined;
        void this.pump();
      }
    }, RECEIPT_MS);
  }
  // Browser storage calls can stop answering, which left a finished file at "Verifying file" forever.
  // After STALL_MS without progress, throw instead: the connection resets and the sender's next
  // "finish" message starts verification again.
  private async verify(t: Transfer, sink: Disk) {
    const watchdog = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => watchdog.abort(Error("Verification stalled. Retrying…")),
        STALL_MS,
      );
    };
    const stalled = new Promise<never>((_, no) =>
      watchdog.signal.addEventListener(
        "abort",
        () => {
          // Release the file's access handle so the retry can open it.
          sink.worker.terminate();
          this.recovering = true;
          no(watchdog.signal.reason);
        },
        { once: true },
      ),
    );
    arm();
    try {
      await Promise.race([sink.close(), stalled]);
      const file = await Promise.race([
        fileHandle(t.id).then((h) => h.getFile()),
        stalled,
      ]);
      return await checksum(file, { signal: watchdog.signal, onProgress: arm });
    } finally {
      clearTimeout(timer);
    }
  }
  async send(file: File, batch?: Batch, thumb?: string) {
    if (!this.online) throw Error("Wait for the other device to connect.");
    if (file.size > 20 * 1024 ** 3) throw Error("File exceeds 20 GiB.");
    const expected = await checksum(file),
      id = uuid();
    const t: Transfer = {
      id,
      name: file.name,
      type: file.type,
      size: file.size,
      expected,
      sender: this.room.role,
      recipient: this.room.role === "owner" ? "guest" : "owner",
      state: "offered",
      offset: 0,
      sha256: null,
      created: Date.now(),
      updated: Date.now(),
      ...(batch ? { batch } : {}),
      ...(validThumb(thumb) ? { thumb } : {}),
    };
    this.sources.set(id, file);
    this.sent.set(id, file);
    this.items.set(id, t);
    this.post({ op: "offer", item: t });
    this.publish();
  }
  async reselect(t: Transfer, file: File) {
    if (file.size !== t.size || (await checksum(file)) !== t.expected)
      throw Error("Select the original file.");
    this.sources.set(t.id, file);
    this.sent.set(t.id, file);
    void this.pump();
  }
  async action(t: Transfer, op: string) {
    if (t.sender === this.room.role) {
      this.post({ op: "action", id: t.id, action: op });
      return;
    }
    if (op === "accept" && t.state === "offered") {
      await this.ensureSpace(t.size);
      t.startedAt = Date.now();
      t.state = "active";
    } else if (op === "pause" && t.state === "active") t.state = "paused";
    else if (op === "resume" && t.state === "paused") t.state = "active";
    else if (
      op === "cancel" &&
      ["active", "paused", "offered"].includes(t.state)
    ) {
      t.state = "cancelled";
      if (this.sink?.id === t.id) {
        await this.sink.disk.close();
        this.sink = undefined;
      }
      await removeTemp(t.id);
    } else return;
    this.publish();
    this.sendStatus(t);
  }
  private async ensureSpace(bytes: number) {
    if (!navigator.storage?.getDirectory)
      throw Error(
        "This browser needs secure, disk-backed storage to receive remotely.",
      );
    const q = await navigator.storage.estimate();
    if (
      q.quota !== undefined &&
      q.usage !== undefined &&
      q.quota - q.usage < bytes
    )
      throw Error("Insufficient browser storage.");
    await navigator.storage.getDirectory();
  }
  private begin(t: Transfer) {
    t.startedAt = Date.now();
    t.state = "active";
  }
  private accepted = new Set<string>();
  private saveAccepted() {
    sessionStorage.setItem(batchKey(this.room), JSON.stringify([...this.accepted]));
  }
  private batchItems(id: string) {
    return [...this.items.values()].filter((t) => t.batch?.id === id);
  }
  // Accepts every file of a batch, and the ones still on their way.
  async acceptBatch(id: string) {
    const mine = () => this.batchItems(id).filter((t) => t.recipient === this.room.role);
    const items = mine();
    const batch = items[0]?.batch;
    if (!batch) return;
    const coming = Math.max(0, batch.bytes - items.reduce((n, t) => n + t.size, 0));
    await this.ensureSpace(
      items.filter((t) => t.state === "offered").reduce((n, t) => n + t.size, 0) + coming,
    );
    this.accepted.add(id);
    this.saveAccepted();
    // Look again: files offered while the storage check ran would otherwise wait forever.
    for (const t of mine())
      if (t.state === "offered") {
        this.begin(t);
        this.sendStatus(t);
      }
    this.publish();
  }
  // Declines or cancels every unfinished file of a batch.
  async cancelBatch(id: string) {
    this.accepted.delete(id);
    this.saveAccepted();
    for (const t of this.batchItems(id))
      if (["offered", "active", "paused"].includes(t.state))
        await this.action(t, "cancel");
  }
  // Files this device sent, kept for previews after the transfer finishes.
  sent = new Map<string, File>();
  // A received file, from browser storage.
  async file(t: Transfer) {
    return (await fileHandle(t.id)).getFile();
  }
  async save(t: Transfer) {
    const picker = (window as unknown as Picker).showSaveFilePicker;
    if (picker) {
      const target = await picker.call(window, { suggestedName: t.name });
      const file = await (await fileHandle(t.id)).getFile();
      await file.stream().pipeTo(await target.createWritable());
      return;
    }
    download(await (await fileHandle(t.id)).getFile(), t.name);
  }
  // Saves received files together: into one folder the person picks where the browser allows
  // it (Chrome and Edge on computers), otherwise as downloads one after another.
  async saveAll(items: Transfer[], progress?: (saved: number) => void) {
    const picker = (window as unknown as Picker).showDirectoryPicker;
    if (picker) {
      // Ask first, while the click still counts as the person's own action.
      const dir = await picker.call(window, { mode: "readwrite", id: "velora" });
      const taken = new Set<string>();
      for (const [i, t] of items.entries()) {
        const name = await freeName(dir, t.name, taken);
        const target = await dir.getFileHandle(name, { create: true });
        await (await this.file(t)).stream().pipeTo(await target.createWritable());
        progress?.(i + 1);
      }
      return;
    }
    for (const [i, t] of items.entries()) {
      if (i) await pause(400);
      download(await this.file(t), t.name);
      progress?.(i + 1);
    }
  }
  // Temporary ZIP files in browser storage, removed after their download.
  private zips = new Set<string>();
  // One ZIP of received files, stored without compression: photos and videos are compressed
  // already, and storing keeps it fast. fflate writes no ZIP64, so the total stays under 4 GB.
  async zip(items: Transfer[], progress?: (bytes: number) => void) {
    const total = items.reduce((n, t) => n + t.size, 0);
    if (total + items.length * 1024 >= 2 ** 32)
      throw Error("A ZIP can hold up to 4 GB. Use Save all instead.");
    const name = "Velora-" + items.length + "-files.zip";
    const picker = (window as unknown as Picker).showSaveFilePicker;
    let picked: FileSystemFileHandle | undefined,
      temp: { id: string; handle: FileSystemFileHandle } | undefined;
    if (picker) picked = await picker.call(window, { suggestedName: name });
    else {
      const id = uuid();
      await trackTemp(id);
      this.zips.add(id);
      const handle = await (await navigator.storage.getDirectory()).getFileHandle(
        "velora-" + id,
        { create: true },
      );
      temp = { id, handle };
    }
    const target = picked ?? temp!.handle;
    // Safari's browser storage has no writable streams: keep the ZIP in memory there.
    const out =
      "createWritable" in target ? await target.createWritable() : undefined;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    const { Zip, ZipPassThrough } = await import("fflate");
    let writing = Promise.resolve(),
      failed: Error | null = null;
    const zip = new Zip((error, chunk) => {
      if (error) failed = error;
      else if (out) writing = writing.then(() => out.write(chunk as Uint8Array<ArrayBuffer>));
      else parts.push(chunk as Uint8Array<ArrayBuffer>);
    });
    try {
      const taken = new Set<string>();
      let done = 0;
      for (const t of items) {
        const entry = new ZipPassThrough(uniqueName(t.name, taken));
        entry.mtime = t.completedAt ?? Date.now();
        zip.add(entry);
        const reader = (await this.file(t)).stream().getReader();
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          entry.push(value);
          // Wait for the disk, so memory holds one piece of the file at a time.
          await writing;
          if (failed) throw failed;
          done += value.length;
          progress?.(done);
        }
        entry.push(new Uint8Array(0), true);
      }
      zip.end();
      await writing;
      if (failed) throw failed;
      await out?.close();
    } catch (e) {
      await out?.abort().catch(() => {});
      if (temp) await removeTemp(temp.id).catch(() => {});
      throw e;
    }
    if (picked) return;
    download(out ? await temp!.handle.getFile() : new Blob(parts, { type: "application/zip" }), name);
    const id = temp!.id;
    setTimeout(() => {
      this.zips.delete(id);
      void removeTemp(id).catch(() => {});
    }, 10 * 60_000);
  }
  async clear() {
    await this.closing;
    for (const t of this.items.values())
      if (t.recipient === this.room.role) await removeTemp(t.id);
    for (const id of this.zips) await removeTemp(id).catch(() => {});
    sessionStorage.removeItem(storageKey(this.room));
    sessionStorage.removeItem(messageKey(this.room));
    sessionStorage.removeItem(batchKey(this.room));
  }
  // Sends up to WINDOW blocks ahead of the receiver's receipts. Waiting for each receipt before
  // the next block left the link idle for a full round trip per block, which on a relay through
  // a distant server cut throughput to a fraction of the line speed.
  private async pump() {
    if (this.busy || !this.online) return;
    this.busy = true;
    const c = this.channel!;
    try {
      for (;;) {
        if (this.channel !== c || c.readyState !== "open") return;
        // With nothing outstanding, restart from the receiver's confirmed offset.
        if (this.flight && !this.flight.ends.length) this.flight = undefined;
        const pipe = this.pipe;
        const via =
          this.pipeReady && this.key && pipe?.readyState === 1 ? "pipe" : "channel";
        let f = this.flight;
        if (f && f.via !== via) {
          // A lost pipe may have dropped its blocks: start again over the DataChannel.
          if (f.via === "pipe") f = this.flight = undefined;
          // A new pipe takes over once the DataChannel's blocks are confirmed.
          else return;
        }
        if (f && (f.stale || f.ends.length >= (via === "pipe" ? PIPE_WINDOW : WINDOW)))
          return;
        const t = f
          ? this.items.get(f.id)
          : [...this.items.values()].find(
              (x) =>
                x.sender === this.room.role &&
                x.state === "active" &&
                this.sources.has(x.id),
            );
        if (!t || t.state !== "active" || !this.sources.has(t.id)) return;
        const flight = (this.flight = f ?? {
          id: t.id,
          next: t.offset,
          ends: [],
          stale: false,
          via,
        });
        if (flight.next >= t.size) {
          // Everything is sent: ask for verification once every block is confirmed.
          if (flight.ends.length || t.offset !== t.size) return;
          flight.finishing = true;
          flight.ends.push(t.size);
          this.post({ op: "finish", id: t.id });
          return;
        }
        const start = flight.next;
        const data = await this.sources
          .get(t.id)!
          .slice(start, start + BLOCK)
          .arrayBuffer();
        // Receipts may have changed the flight while the file was being read.
        if (this.flight !== flight || flight.next !== start) continue;
        if (flight.stale || t.state !== "active") continue;
        if (this.channel !== c || c.readyState !== "open") return;
        flight.next = start + data.byteLength;
        flight.ends.push(flight.next);
        if (via === "pipe") {
          await this.sendPipe(pipe!, t, start, data);
          continue;
        }
        this.post({
          op: "block",
          id: t.id,
          offset: start,
          length: data.byteLength,
        });
        const frame = Math.min(16384, this.pc?.sctp?.maxMessageSize || 16384);
        for (let n = 0; n < data.byteLength; n += frame) {
          while (c.bufferedAmount > HIGH_WATER) {
            if (c.readyState !== "open") throw Error("Disconnected.");
            await drained(c);
          }
          c.send(data.slice(n, n + frame));
        }
      }
    } catch (e) {
      // A channel that closed mid-block reconnects and resumes by itself, so its send error is not news.
      if (c.readyState === "open") this.error(describe(e));
      this.reset();
      this.schedule();
    } finally {
      this.busy = false;
      this.watchReceipts();
    }
  }
  private reset() {
    this.generation++;
    const c = this.channel,
      p = this.pc;
    this.channel = undefined;
    this.pc = undefined;
    c?.close();
    p?.close();
    this.block = undefined;
    this.flight = undefined;
    this.pendingIce = [];
    // Each connection agrees on a new key and opens its own pipe.
    this.key = undefined;
    this.dropPipe();
    this.publish();
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.stall);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisible);
    this.socket.disconnect();
    this.reset();
    if (this.sink) {
      this.closing = this.sink.disk.close().catch(() => {});
      this.sink = undefined;
    }
  }
}
