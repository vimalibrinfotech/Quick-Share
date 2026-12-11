import { removeTemp, trackTemp } from "./storage";
import { io, type Socket } from "socket.io-client";
import {
  checksum,
  describe,
  request,
  type Transfer,
  type Invite,
  type JoinRequest,
} from "./client";

type Room = Partial<Invite> & { token: string; role: "owner" | "guest" };
type Signal = {
  type: "offer" | "answer" | "candidate";
  sdp?: string;
  candidate?: RTCIceCandidateInit;
};
type Notice = (items: Transfer[], peer: boolean, route: string) => void;
const BLOCK = 1024 * 1024;
// Verification gives up after this long without progress, then retries over a fresh connection.
const STALL_MS = 30_000;
const storageKey = (room: Room) =>
  "vimalshare-transfers-" + room.token.slice(0, 20);
async function fileHandle(id: string) {
  return (await navigator.storage.getDirectory()).getFileHandle("vimalshare-" + id);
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
  private ack?: { id: string; end: number };
  constructor(
    public room: Room,
    private notify: Notice,
    private error: (s: string) => void,
    onJoinRequest?: (r: JoinRequest) => void,
  ) {
    try {
      for (const t of JSON.parse(
        sessionStorage.getItem(storageKey(room)) || "[]",
      ))
        this.items.set(t.id, t);
    } catch {}
    this.socket = io({
      auth: { token: room.token },
      transports: ["websocket"],
      autoConnect: false,
    });
    this.socket.on("connect", () => this.socket.emit("ready"));
    this.socket.on("peer", () => {
      if (room.role === "owner")
        void this.offerConnection().catch((e) => this.error(describe(e)));
      else if (!this.pc) this.socket.emit("ready");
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
    this.socket.on("connect_error", (e) => this.error(e.message));
    this.socket.on("left", () => this.reset());
    this.socket.on("disconnect", () => this.reset());
    this.socket.connect();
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
    sessionStorage.setItem(storageKey(this.room), JSON.stringify(list));
    this.notify(list, !!this.online, this.route);
  }
  private post(data: unknown) {
    if (this.online) this.channel!.send(JSON.stringify(data));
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
    pc.onicecandidate = (e) => {
      if (e.candidate)
        this.socket.emit("signal", {
          type: "candidate",
          candidate: e.candidate.toJSON(),
        });
    };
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
      const pc = await this.connect();
      this.attach(pc.createDataChannel("files", { ordered: true }));
      await pc.setLocalDescription(await pc.createOffer());
      this.socket.emit("signal", pc.localDescription?.toJSON());
    } finally {
      this.making = false;
    }
  }
  private async signal(s: Signal) {
    if (s.type === "candidate") {
      if (s.candidate) {
        if (this.pc?.remoteDescription)
          await this.pc.addIceCandidate(s.candidate);
        else this.pendingIce.push(s.candidate);
      }
      return;
    }
    if (s.type === "offer" && this.room.role === "guest") {
      if (this.pc) this.reset();
      const pc = await this.connect();
      await pc.setRemoteDescription({ type: "offer", sdp: s.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      this.socket.emit("signal", pc.localDescription?.toJSON());
    } else if (
      s.type === "answer" &&
      this.room.role === "owner" &&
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
    let chain = Promise.resolve(),
      queued = 0;
    channel.onopen = async () => {
      this.publish();
      for (const t of this.items.values())
        if (t.sender === this.room.role) this.post({ op: "offer", item: t });
      const stats = await this.pc?.getStats();
      stats?.forEach((report) => {
        if (
          report.type === "candidate-pair" &&
          report.state === "succeeded" &&
          report.nominated
        ) {
          const relayed = [
            report.localCandidateId,
            report.remoteCandidateId,
          ].some((key) => stats.get(key)?.candidateType === "relay");
          this.route = relayed ? "Encrypted relay" : "Direct internet";
          this.publish();
        }
      });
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
      chain = chain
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
        const t = this.items.get(b.id)!;
        // Transferring the buffer to the disk worker detaches it on this thread.
        const blockEnd = b.offset + b.filled;
        this.block = undefined;
        if (t.state === "active") {
          const disk = await this.disk(t);
          t.offset = await disk.call("write", {
            bytes: b.data.buffer,
            offset: b.offset,
          });
          if (Date.now() - this.touched > 300000) {
            await trackTemp(t.id);
            this.touched = Date.now();
          }
        }
        this.sendStatus(t, blockEnd);
        this.publish();
      }
      return;
    }
    if (raw.length > 8192) throw Error("Invalid control frame.");
    const m = JSON.parse(raw);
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
        !/^[0-9a-f]{64}$/.test(p.expected)
      )
        throw Error("Invalid file offer.");
      let t = this.items.get(p.id);
      if (!t) {
        if (this.items.size >= 256)
          throw Error("Transfer history is full. Start a new link.");
        t = {
          ...p,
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
      if (t.state === "active" || t.state === "paused") await this.disk(t);
      this.sendStatus(t);
      this.publish();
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
      if (
        this.ack?.id === t.id &&
        (m.ackFor === this.ack.end ||
          ["verified", "failed", "cancelled"].includes(t.state))
      )
        this.ack = undefined;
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
        m.offset !== t.offset ||
        m.offset + m.length > t.size
      )
        throw Error("Invalid block offset.");
      this.block = {
        id: t.id,
        offset: t.offset,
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
  async send(file: File) {
    if (!this.online) throw Error("Wait for the other device to connect.");
    if (file.size > 20 * 1024 ** 3) throw Error("File exceeds 20 GiB.");
    const expected = await checksum(file),
      id = crypto.randomUUID();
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
    };
    this.sources.set(id, file);
    this.items.set(id, t);
    this.post({ op: "offer", item: t });
    this.publish();
  }
  async reselect(t: Transfer, file: File) {
    if (file.size !== t.size || (await checksum(file)) !== t.expected)
      throw Error("Select the original file.");
    this.sources.set(t.id, file);
    void this.pump();
  }
  async action(t: Transfer, op: string) {
    if (t.sender === this.room.role) {
      this.post({ op: "action", id: t.id, action: op });
      return;
    }
    if (op === "accept" && t.state === "offered") {
      if (!navigator.storage?.getDirectory)
        throw Error(
          "This browser needs secure, disk-backed storage to receive remotely.",
        );
      const q = await navigator.storage.estimate();
      if (
        q.quota !== undefined &&
        q.usage !== undefined &&
        q.quota - q.usage < t.size
      )
        throw Error("Insufficient browser storage.");
      await navigator.storage.getDirectory();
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
  async save(t: Transfer) {
    const picker = (
      window as unknown as {
        showSaveFilePicker?: (o: {
          suggestedName: string;
        }) => Promise<FileSystemFileHandle>;
      }
    ).showSaveFilePicker;
    if (picker) {
      const target = await picker.call(window, { suggestedName: t.name });
      const file = await (await fileHandle(t.id)).getFile();
      await file.stream().pipeTo(await target.createWritable());
      return;
    }
    const file = await (await fileHandle(t.id)).getFile();
    const a = document.createElement("a");
    const url = URL.createObjectURL(file);
    a.href = url;
    a.download = t.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async clear() {
    await this.closing;
    for (const t of this.items.values())
      if (t.recipient === this.room.role) await removeTemp(t.id);
    sessionStorage.removeItem(storageKey(this.room));
  }
  private async pump() {
    if (this.busy || this.ack || !this.online) return;
    const t = [...this.items.values()].find(
      (x) =>
        x.sender === this.room.role &&
        x.state === "active" &&
        this.sources.has(x.id),
    );
    if (!t) return;
    this.busy = true;
    const c = this.channel!;
    try {
      if (t.offset === t.size) {
        this.ack = { id: t.id, end: t.size };
        this.post({ op: "finish", id: t.id });
        return;
      }
      const start = t.offset;
      const data = await this.sources
        .get(t.id)!
        .slice(start, start + BLOCK)
        .arrayBuffer();
      if (
        this.channel !== c ||
        c.readyState !== "open" ||
        t.state !== "active" ||
        t.offset !== start ||
        this.ack
      )
        return;
      this.ack = { id: t.id, end: start + data.byteLength };
      this.post({
        op: "block",
        id: t.id,
        offset: start,
        length: data.byteLength,
      });
      const frame = Math.min(16384, this.pc?.sctp?.maxMessageSize || 16384);
      for (let n = 0; n < data.byteLength; n += frame) {
        while (c.bufferedAmount > 262144) {
          if (c.readyState !== "open") throw Error("Disconnected.");
          await new Promise((r) => setTimeout(r, 5));
        }
        c.send(data.slice(n, n + frame));
      }
    } catch (e) {
      // A channel that closed mid-block reconnects and resumes by itself, so its send error is not news.
      if (c.readyState === "open") this.error(describe(e));
      this.reset();
      this.schedule();
    } finally {
      this.busy = false;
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
    this.ack = undefined;
    this.pendingIce = [];
    this.publish();
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retry);
    this.socket.disconnect();
    this.reset();
    if (this.sink) {
      this.closing = this.sink.disk.close().catch(() => {});
      this.sink = undefined;
    }
  }
}
