import { io, type Socket } from "socket.io-client";
import {
  checksum,
  request,
  describe,
  uuid,
  type Batch,
  type JoinRequest,
  type Snapshot,
  type Transfer,
} from "./client";
import { validMessage, type Message } from "./messages";

type Source = { file: File; digest?: string; hashing?: AbortController };

export class Nearby {
  socket: Socket;
  state?: Snapshot;
  sources = new Map<string, Source>();
  private reachable = false;
  private poll: ReturnType<typeof setInterval>;
  private running = false;
  private closed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private batchSize: number;
  private delay = 300;
  private fetching?: Promise<void>;
  private snapshotAt = 0;
  private sending?: { id: string; controller: AbortController; since: number };
  private onOffline = () => {
    this.reachable = false;
    this.connection(false);
    this.sending?.controller.abort();
  };
  private reconnect = () => {
    if (this.closed) return;
    if (this.sending && Date.now() - this.sending.since > 10_000)
      this.sending.controller.abort();
    void this.refresh().catch(() => {});
  };
  private onVisible = () => {
    if (document.visibilityState === "visible") this.reconnect();
  };
  constructor(
    private token: string,
    private chunk: number,
    private maxChunk: number,
    private update: (s: Snapshot) => void,
    private notice: (s: string) => void,
    private connection: (v: boolean) => void,
    paired: () => void,
    onJoinRequest?: (r: JoinRequest) => void,
    private onMessages?: (list: Message[], incoming?: Message) => void,
  ) {
    this.batchSize = chunk;
    this.socket = io({
      auth: { token },
      transports: ["websocket"],
      autoConnect: false,
    });
    this.socket.on("connect", () => {
      connection(true);
      void this.refresh().catch((e) => notice(describe(e)));
      void this.loadMessages();
    });
    this.socket.on("message", (m: Message, ack?: () => void) => {
      ack?.();
      if (!validMessage(m) || this.messages.some((x) => x.id === m.id)) return;
      this.messages.push(m);
      this.messages = this.messages.slice(-100);
      this.onMessages?.([...this.messages], m);
    });
    this.socket.on("message-status", (s: { id?: string; state?: string }) => {
      if (s?.state !== "delivered" || typeof s.id !== "string") return;
      const mine = this.messages.find((x) => x.id === s.id);
      // The notice can beat the reply to our own request; keep it for when that reply lands.
      if (!mine) this.deliveredEarly.add(s.id);
      else if (mine.state !== "delivered") {
        mine.state = "delivered";
        this.onMessages?.([...this.messages]);
      }
    });
    this.socket.on("connect_error", () => connection(false));
    this.socket.on("disconnect", () => connection(false));
    this.socket.on(
      "devices",
      () => void this.refresh().catch((e) => notice(describe(e))),
    );
    this.socket.on("paired", paired);
    this.socket.on("join-request", (r: JoinRequest) => {
      if (/^[a-f0-9]{32}$/.test(r?.id) && typeof r.name === "string")
        onJoinRequest?.({ id: r.id, name: r.name.slice(0, 48) });
    });
    this.socket.on("transfer", (t: Transfer) => this.merge(t));
    this.socket.connect();
    window.addEventListener("online", this.reconnect);
    window.addEventListener("pageshow", this.reconnect);
    window.addEventListener("offline", this.onOffline);
    document.addEventListener("visibilitychange", this.onVisible);
    this.poll = setInterval(() => {
      const active = this.state?.transfers.some((t) => t.state === "active");
      // The host's own addresses can change with no event on the page (a phone's hotspot is switched
      // on from the quick settings), so the host looks again every few seconds while it is on screen.
      const addressesMayChange =
        this.state?.adapters !== undefined &&
        document.visibilityState === "visible" &&
        Date.now() - this.snapshotAt > 5_000;
      if (!this.socket.connected || !this.reachable || addressesMayChange || (active && Date.now() - this.snapshotAt > 12_000))
        void this.refresh().catch(() => this.connection(false));
    }, 2500);
  }
  // Texts between this device and the others paired with the laptop. The laptop keeps them in
  // memory for an hour, so a reconnecting device gets what arrived while it was away.
  messages: Message[] = [];
  private deliveredEarly = new Set<string>();
  private async loadMessages() {
    try {
      const r = await request<{ messages: Message[] }>("/api/messages", this.token);
      if (this.closed) return;
      // Keep local texts that are still being sent or failed; the laptop's copy wins otherwise.
      const local = this.messages.filter((m) => m.state === "sending" || m.state === "failed");
      const known = new Set(r.messages.map((m) => m.id));
      this.messages = [...r.messages.filter(validMessage), ...local.filter((m) => !known.has(m.id))];
      this.onMessages?.([...this.messages]);
    } catch {}
  }
  async sendMessage(to: string, text: string, secret = false) {
    const draft: Message = {
      id: uuid(),
      from: this.state?.device || "",
      to,
      text,
      secret,
      at: Date.now(),
      state: "sending",
    };
    this.messages.push(draft);
    this.onMessages?.([...this.messages]);
    try {
      const r = await request<{ message: Message }>("/api/messages", this.token, { to, text, secret });
      // The laptop's copy replaces the draft; a delivery notice may already have arrived for it.
      const sent = r.message;
      if (this.deliveredEarly.delete(sent.id)) sent.state = "delivered";
      const i = this.messages.findIndex((m) => m.id === draft.id);
      if (!this.messages.some((m) => m.id === sent.id)) this.messages.splice(i, 1, sent);
      else this.messages.splice(i, 1);
    } catch (e) {
      draft.state = "failed";
      this.onMessages?.([...this.messages]);
      throw e;
    }
    this.onMessages?.([...this.messages]);
  }
  async retryMessage(id: string) {
    const failed = this.messages.find((m) => m.id === id && m.state === "failed");
    if (!failed) return;
    this.messages = this.messages.filter((m) => m !== failed);
    await this.sendMessage(failed.to, failed.text, failed.secret);
  }
  async clearMessages() {
    this.messages = [];
    this.onMessages?.([]);
    await request("/api/messages/clear", this.token, {});
  }
  // Host only: answer a device that entered the invite's join code.
  async decide(id: string, allow: boolean) {
    await request("/api/join-code/decide", this.token, { request: id, allow });
  }
  refresh(): Promise<void> {
    if (!this.fetching)
      this.fetching = request<Snapshot>("/api/state", this.token, undefined, {
        signal: AbortSignal.timeout(8000),
      })
        .then((s) => {
          if (!this.closed) {
            this.reachable = true;
            this.snapshotAt = Date.now();
            this.connection(true);
            const merged = new Map(s.transfers.map((t) => [t.id, t]));
            for (const t of this.state?.transfers || []) {
              const other = merged.get(t.id);
              if (other && (t.revision || 0) > (other.revision || 0))
                merged.set(t.id, t);
            }
            s.transfers = [...merged.values()].sort(
              (a, b) => b.created - a.created,
            );
            this.state = s;
            for (const t of s.transfers) this.removeFinishedSource(t);
            this.update(s);
            void this.pump();
          }
        })
        .catch((e) => {
          this.reachable = false;
          this.connection(false);
          throw e;
        })
        .finally(() => {
          this.fetching = undefined;
        });
    return this.fetching;
  }
  private merge(...updates: Transfer[]) {
    if (!this.state || this.closed) return;
    const byId = new Map(this.state.transfers.map((x) => [x.id, x]));
    for (const t of updates) {
      const previous = byId.get(t.id);
      if (previous && (previous.revision || 0) > (t.revision || 0)) continue;
      this.removeFinishedSource(t);
      byId.set(t.id, t);
    }
    this.state = {
      ...this.state,
      transfers: [...byId.values()].sort((a, b) => b.created - a.created),
    };
    this.update(this.state);
    void this.pump();
  }
  private removeFinishedSource(t: Transfer) {
    if (this.sending?.id === t.id && (t.state === "paused" || t.state === "cancelled"))
      this.sending.controller.abort();
    if (["offered", "active", "paused"].includes(t.state)) return;
    this.sources.get(t.id)?.hashing?.abort();
    this.sources.delete(t.id);
  }
  async send(file: File, recipient: string, batch?: Batch, thumb?: string) {
    const t = await request<Transfer>("/api/files", this.token, {
      recipient,
      name: file.name,
      size: file.size,
      type: file.type,
      expected: null,
      batch,
      thumb,
    });
    this.sources.set(t.id, { file });
    this.sent.set(t.id, file);
    this.merge(t);
    void this.pump();
  }
  // Files this device sent, kept for previews after the transfer finishes.
  sent = new Map<string, File>();
  // The laptop's copy of a file for this device: a ticket cookie, then a streamable URL.
  async previewUrl(t: Transfer) {
    await request("/api/files/" + t.id + "/ticket", this.token, {});
    return "/api/files/" + t.id + "/preview";
  }
  async reselect(t: Transfer, file: File) {
    if (file.size !== t.size)
      throw Error("Choose the same original file to resume.");
    const digest = t.expected ? await checksum(file) : undefined;
    if (t.expected && digest !== t.expected)
      throw Error("Choose the same original file to resume.");
    this.sources.set(t.id, { file, digest });
    this.sent.set(t.id, file);
    await this.refresh();
    void this.pump();
  }
  async action(t: Transfer, action: string) {
    const path = "/api/files/" + t.id + "/action";
    for (let i = 0; ; i++) {
      try {
        this.merge(await request<Transfer>(path, this.token, { action }, {
          signal: AbortSignal.timeout(12_000),
        }));
        return;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 8) {
          void this.refresh().catch(() => {});
          throw e;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
  // Accepts, or declines and cancels, every file of a batch at once. The laptop also accepts
  // files of an accepted batch that arrive later.
  async batchAction(id: string, action: "accept" | "cancel") {
    const r = await request<{ transfers: Transfer[] }>(
      "/api/batches/" + id + "/action",
      this.token,
      { action },
      { signal: AbortSignal.timeout(60_000) },
    );
    this.merge(...r.transfers);
  }
  async verify(t: Transfer, file: File, onProgress: (bytesRead: number) => void) {
    if (file.size !== t.size)
      throw Error("Select the downloaded file. Its size differs from the original.");
    await this.verifyDigest(t, await checksum(file, { onProgress }));
  }
  async verifyDigest(t: Transfer, sha256: string) {
    this.merge(
      await request<Transfer>("/api/files/" + t.id + "/verify", this.token, { sha256 }),
    );
  }
  private hashSource(t: Transfer, source: Source) {
    if (source.digest || source.hashing) return;
    const hashing = new AbortController();
    source.hashing = hashing;
    void checksum(source.file, { signal: hashing.signal })
      .then((digest) => {
        source.digest = digest;
        void this.pump();
      })
      .catch((e) => {
        if (hashing.signal.aborted) return;
        this.sources.delete(t.id);
        if (this.state) this.update({ ...this.state });
        this.notice(describe(e));
      });
  }
  private async uploadRequest<T>(id: string, url: string, body: unknown, options: RequestInit, timeout: number) {
    const controller = new AbortController();
    this.sending = { id, controller, since: Date.now() };
    const deadline = setTimeout(() => controller.abort(), timeout);
    try {
      return await request<T>(url, this.token, body, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(deadline);
      this.sending = undefined;
    }
  }
  private async pump() {
    if (this.running || this.closed || !this.state || !this.reachable) return;
    this.running = true;
    try {
      while (!this.closed && this.reachable) {
        const t = this.state.transfers.find(
          (x) =>
            x.sender === this.state?.device &&
            x.state === "active" &&
            this.sources.has(x.id),
        );
        if (!t) break;
        const path = "/api/files/" + t.id;
        const source = this.sources.get(t.id)!;
        this.hashSource(t, source);
        if (t.offset === t.size) {
          if (!source.digest) break;
          this.merge(
            await this.uploadRequest<Transfer>(t.id, path + "/finish", {
              sha256: source.digest,
            }, {}, 900_000),
          );
          continue;
        }
        const started = performance.now();
        const data = source.file.slice(t.offset, t.offset + this.batchSize);
        const ack = await this.uploadRequest<{ offset: number }>(
          t.id,
          path + "/chunk?offset=" + t.offset,
          undefined,
          {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              ...(source.digest && !t.expected ? { "x-velora-sha256": source.digest } : {}),
            },
            body: data,
          },
          90_000,
        );
        const latest = this.state.transfers.find((x) => x.id === t.id);
        if (latest && latest.offset < ack.offset)
          this.merge({ ...latest, offset: ack.offset });
        const elapsed = performance.now() - started;
        // Aim for roughly one to two seconds between durable checkpoints.
        if (elapsed < 1000 && data.size === this.batchSize)
          this.batchSize = Math.min(this.maxChunk, this.batchSize * 2);
        else if (elapsed > 2400)
          this.batchSize = Math.max(this.chunk, Math.floor(this.batchSize / 2));
        this.delay = 300;
      }
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (this.closed) return;
      if (status && status !== 409) this.notice(describe(e));
      if (!status) {
        this.batchSize = this.chunk;
        this.reachable = false;
        this.connection(false);
      }
      if (!this.closed) {
        clearTimeout(this.retry);
        this.retry = setTimeout(() => {
          void this.refresh().catch(() => {});
        }, this.delay);
        this.delay = Math.min(8000, this.delay * 2);
      }
    } finally {
      this.running = false;
    }
  }
  dispose() {
    this.closed = true;
    clearInterval(this.poll);
    clearTimeout(this.retry);
    window.removeEventListener("online", this.reconnect);
    window.removeEventListener("pageshow", this.reconnect);
    window.removeEventListener("offline", this.onOffline);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.sending?.controller.abort();
    for (const source of this.sources.values()) source.hashing?.abort();
    this.socket.disconnect();
  }
}
