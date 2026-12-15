import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
import { digestFile } from "../public/digest.js";

// Exercise the shipped remote controller and storage worker with an ordered in-process channel.
// Browser/ICE negotiation and physical disk throughput are separate test targets.
test("remote binary protocol waits for approval, pauses, reconnects and verifies both directions", async (t) => {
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
  const socket = { on() {}, connect() {}, disconnect() {}, emit() {} };
  const modules = {
    "socket.io-client": { io: () => socket },
    "./client": {
      checksum: (file, options = {}) => digestFile(file, options.onProgress),
      describe: (e) => e.message,
    },
    "./storage": { trackTemp: async () => {}, removeTemp: async () => {} },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name) => modules[name],
    sessionStorage: storage,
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
  const { Remote } = exports,
    make = (role) =>
      new Remote(
        { role, token: role.padEnd(43, "x") },
        () => {},
        (e) => errors.push(e),
      );
  const a = make("owner"),
    b = make("guest");
  t.after(() => {
    a.dispose();
    b.dispose();
  });
  // The most blocks one side had sent without a receipt, seen whenever it sends a block header.
  let deepest = 0;
  const note = (sender, data) => {
    if (typeof data === "string" && JSON.parse(data).op === "block")
      deepest = Math.max(deepest, sender.flight?.ends.length ?? 0);
  };
  const connect = () => {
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
  const wait = async (check) => {
    const end = Date.now() + 8000;
    while (!check()) {
      if (errors.length) assert.fail(errors.join("; "));
      if (Date.now() > end) assert.fail("Protocol timed out");
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  connect();
  for (const [sender, receiver, name] of [
    [a, b, "first"],
    [b, a, "second"],
  ]) {
    const bytes = randomBytes(8_900_003);
    await sender.send(new File([bytes], name + ".bin"));
    await wait(() =>
      [...receiver.items.values()].some((i) => i.name === name + ".bin"),
    );
    const item = [...receiver.items.values()].find(
      (i) => i.name === name + ".bin",
    );
    assert.equal(item.state, "offered");
    assert.equal(item.offset, 0);
    const original = sender.channel.send;
    let interrupted = false;
    sender.channel.send = (data) => {
      if (
        typeof data === "string" &&
        JSON.parse(data).op === "block" &&
        JSON.parse(data).offset > 0 &&
        !interrupted
      ) {
        interrupted = true;
        setImmediate(() => {
          a.reset();
          b.reset();
          connect();
        });
        return;
      }
      if (!interrupted || typeof data === "string") original(data);
    };
    await receiver.action(item, "accept");
    await receiver.action(item, "pause");
    await wait(() => sender.items.get(item.id).state === "paused");
    await receiver.action(item, "resume");
    await wait(() => sender.items.get(item.id).state === "verified");
    assert.equal(interrupted, true);
    assert.equal(item.state, "verified");
    assert.ok(item.startedAt >= item.created);
    assert.ok(item.completedAt >= item.startedAt);
    assert.equal(sender.items.get(item.id).startedAt, item.startedAt);
    assert.equal(sender.items.get(item.id).completedAt, item.completedAt);
    assert.deepEqual(files.get("vimalshare-" + item.id).bytes, bytes);
  }
  assert.deepEqual(errors, []);
  assert.ok(deepest > 1, "the sender keeps several blocks in flight");
});
