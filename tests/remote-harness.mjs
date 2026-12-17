import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { digestFile } from "../public/digest.js";

// Runs the shipped remote controller and storage worker in-process, joined by an ordered fake
// DataChannel and, optionally, a fake server pipe. Browser/ICE negotiation and physical disk
// throughput are separate test targets.
export async function harness(t, { pipe = "" } = {}) {
  const sources = await Promise.all(
    ["lib/remote.ts", "public/sink.js"].map((p) => readFile(p, "utf8")),
  );
  const compiled = ts.transpileModule(sources[0], {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const store = new Map(),
    files = new Map(),
    errors = [];
  const storage = {
    getItem: (k) => store.get(k) || null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  function fileHandle(name) {
    const file = files.get(name) || { bytes: Buffer.alloc(0) };
    files.set(name, file);
    return {
      getFile: async () => new File([file.bytes], name),
      createSyncAccessHandle: async () => ({
        getSize: () => file.bytes.length,
        flush() {},
        close() {},
        truncate: (size) => {
          file.bytes = file.bytes.subarray(0, size);
        },
        write(buffer, { at }) {
          assert.equal(at, file.bytes.length);
          file.bytes = Buffer.concat([file.bytes, Buffer.from(buffer)]);
          return buffer.byteLength;
        },
      }),
    };
  }
  const navigator = {
    storage: {
      getDirectory: async () => ({
        getFileHandle: async (name) => fileHandle(name),
      }),
      estimate: async () => ({ quota: 2 ** 30, usage: 0 }),
    },
  };
  class Worker {
    constructor() {
      const self = {
        postMessage: (data) => queueMicrotask(() => this.onmessage({ data })),
      };
      vm.runInNewContext(sources[1], { self, navigator });
      this.postMessage = (data, transfer = []) => {
        const received = structuredClone(data, { transfer });
        queueMicrotask(() => self.onmessage({ data: received }));
      };
    }
    terminate() {}
  }

  // The server pipe, as server/pipe.mjs behaves: it pairs the owner and guest sockets and
  // hands binary messages to the partner. `tamper` may change a frame on the way.
  const pipes = { owner: null, guest: null, frames: 0, tamper: null };
  const other = (role) => (role === "owner" ? "guest" : "owner");
  class WebSocket {
    constructor() {
      this.readyState = 0;
      setImmediate(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }
    deliver(data) {
      setImmediate(() => {
        if (this.readyState === 1) this.onmessage?.({ data });
      });
    }
    send(data) {
      if (this.readyState !== 1) return;
      if (typeof data === "string") {
        this.role = JSON.parse(data).token.startsWith("owner") ? "owner" : "guest";
        const old = pipes[this.role];
        pipes[this.role] = this;
        old?.close();
        const partner = pipes[other(this.role)];
        if (partner)
          for (const s of [this, partner]) s.deliver('{"type":"paired"}');
        return;
      }
      const frame = new Uint8Array(data);
      pipes.frames++;
      pipes.tamper?.(frame);
      pipes[other(this.role)]?.deliver(frame.buffer);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (pipes[this.role] === this) {
        pipes[this.role] = null;
        pipes[other(this.role)]?.deliver('{"type":"unpaired"}');
      }
      setImmediate(() => this.onclose?.());
    }
  }

  const socket = { on() {}, connect() {}, disconnect() {}, emit() {} };
  const messages = {};
  vm.runInNewContext(
    ts.transpileModule(await readFile("lib/messages.ts", "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    { exports: messages, URL },
  );
  const load = async (file, context = {}) => {
    const out = {};
    vm.runInNewContext(
      ts.transpileModule(await readFile(file, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
      { exports: out, ...context },
    );
    return out;
  };
  const client = await load("lib/client.ts", { crypto });
  const modules = {
    "./messages": messages,
    "./batches": await load("lib/batches.ts"),
    "./thumb": await load("lib/thumb.ts"),
    "socket.io-client": { io: () => socket },
    "./client": {
      checksum: (file, options = {}) => digestFile(file, options.onProgress),
      describe: (e) => e.message,
      uuid: client.uuid,
    },
    "./storage": { trackTemp: async () => {}, removeTemp: async () => {} },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name) => modules[name],
    sessionStorage: storage,
    localStorage: { getItem: (k) => (k === "velora-pipe" ? pipe : null) },
    location: { href: "http://127.0.0.1:4243/" },
    WebSocket,
    URL,
    btoa,
    atob,
    navigator,
    Worker,
    crypto,
    Date,
    setTimeout,
    clearTimeout,
    AbortController,
    ArrayBuffer,
    Uint8Array,
  });
  // Each side's latest message list, and every message that arrived.
  const inbox = { owner: [], guest: [], arrived: [] };
  const { Remote } = exports,
    make = (role) =>
      new Remote(
        { role, token: role.padEnd(43, "x") },
        () => {},
        (e) => e && errors.push(e),
        undefined,
        (list, incoming) => {
          inbox[role] = list;
          if (incoming) inbox.arrived.push([role, incoming.text]);
        },
      );
  const a = make("owner"),
    b = make("guest");
  t.after(() => {
    a.dispose();
    b.dispose();
  });
  // The most blocks one side had sent without a receipt, seen whenever it sends a block header,
  // and the binary frames that went over the DataChannel.
  const seen = { deepest: 0, channelFrames: 0 };
  const note = (sender, data) => {
    if (typeof data !== "string") seen.channelFrames++;
    else if (JSON.parse(data).op === "block")
      seen.deepest = Math.max(seen.deepest, sender.flight?.ends.length ?? 0);
  };
  // WebRTC statistics as a browser reports them: `relayed` lists a TURN relay pair, otherwise
  // the selected pair is not listed yet, as happens right after a channel opens.
  const peer = (relayed) => ({
    close() {},
    getStats: async () =>
      new Map(
        relayed
          ? [
              ["T", { type: "transport", selectedCandidatePairId: "P" }],
              ["P", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "L", remoteCandidateId: "R" }],
              ["L", { type: "local-candidate", candidateType: "relay" }],
              ["R", { type: "remote-candidate", candidateType: "srflx" }],
            ]
          : [],
      ),
  });
  // `relay` names the side whose statistics show a relayed route.
  const connect = ({ relay } = {}) => {
    if (relay) {
      a.pc = peer(relay === "owner");
      b.pc = peer(relay === "guest");
    }
    const gen = () => ({
      readyState: "open",
      bufferedAmount: 0,
      close() {
        this.readyState = "closed";
      },
    });
    const x = gen(),
      y = gen();
    x.send = (data) => {
      note(a, data);
      setImmediate(() => {
        if (y.readyState === "open") y.onmessage({ data });
      });
    };
    y.send = (data) => {
      note(b, data);
      setImmediate(() => {
        if (x.readyState === "open") x.onmessage({ data });
      });
    };
    a.attach(x);
    b.attach(y);
    x.onopen();
    y.onopen();
  };
  const wait = async (check, ms = 8000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (errors.length) assert.fail(errors.join("; "));
      if (Date.now() > end) assert.fail("Protocol timed out");
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  return { a, b, connect, wait, files, errors, pipes, seen, inbox, store };
}
