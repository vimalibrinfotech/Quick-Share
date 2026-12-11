import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
import { harness } from "./harness.mjs";

test("Nearby offers immediately and resumes from the host offset after Wi-Fi loss and a sender reload", { timeout: 15000 }, async (t) => {
  const h = await harness({ listen: false });
  t.after(h.cleanup);
  const phone = await h.join();
  const source = Buffer.alloc(34 * 1024 * 1024, 42);
  const file = new File([source], "phone-video.bin");
  const digest = createHash("sha256").update(source).digest("hex");
  const receipt = Promise.withResolvers();
  const uploaded = Promise.withResolvers();
  const verified = Promise.withResolvers();
  const batches = [];
  const offlineAfterCommit = Promise.withResolvers();
  const reloadAfterReconnect = Promise.withResolvers();
  const browser = new EventTarget();
  const page = new EventTarget();
  page.visibilityState = "visible";
  const offsets = [];
  const notices = [];
  let hashStarted = false;
  const { body: config } = await h.call("/api/config", "");
  const code = await readFile(new URL("../lib/nearby.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    window: browser, document: page, AbortController, AbortSignal, setInterval, clearInterval, setTimeout, clearTimeout,
    performance: { now: () => 0 },
    require: (name) => {
      if (name === "socket.io-client") {
        return { io: () => ({ on() {}, connect() {}, disconnect() {}, connected: true }) };
      }
      return {
        describe: (error) => error.message,
        checksum: (input) => {
          assert.equal(input, file);
          hashStarted = true;
          return receipt.promise;
        },
        request: async (url, token, body, options) => {
          if (options?.body) {
            batches.push(options.body.size);
            options = { ...options, body: Buffer.from(await options.body.arrayBuffer()) };
          }
          const result = await h.call(url, token, body, options);
          if (!result.r.ok) {
            throw Object.assign(Error(result.body.error), { status: result.r.status });
          }
          if (options?.method === "PUT") {
            offsets.push(result.body.offset);
            if (offsets.length <= 2) {
              // First lose the ACK, then reload the tab after the next chunk reaches disk.
              (offsets.length === 1 ? offlineAfterCommit : reloadAfterReconnect).resolve();
              await new Promise((_, reject) =>
                options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
            }
          }
          return result.body;
        },
      };
    },
  });
  const createClient = () => new exports.Nearby(
    phone.token, config.chunkSize, config.maxChunkSize,
    (snapshot) => {
      const transfer = snapshot.transfers[0];
      if (transfer?.offset === file.size) uploaded.resolve(transfer);
      if (transfer?.state === "verified") verified.resolve(transfer);
    },
    (message) => {
      notices.push(message);
      uploaded.reject(Error(message));
      verified.reject(Error(message));
    },
    () => {},
    () => {},
  );
  let client = createClient();
  t.after(() => client.dispose());
  // Errors can arrive before the test starts awaiting the transfer milestones.
  void uploaded.promise.catch(() => {});
  void verified.promise.catch(() => {});
  await client.refresh();
  await client.send(file, "host");
  assert.equal(hashStarted, false);
  const offer = client.state.transfers[0];
  assert.equal(offer.state, "offered");
  const accept = await h.call("/api/files/" + offer.id + "/action", h.hostToken, { action: "accept" });
  assert.equal(accept.r.status, 200);
  await client.refresh();
  await offlineAfterCommit.promise;
  browser.dispatchEvent(new Event("offline"));
  await new Promise((resolve) => setImmediate(resolve));
  browser.dispatchEvent(new Event("online"));
  page.dispatchEvent(new Event("visibilitychange"));
  await reloadAfterReconnect.promise;
  client.dispose();
  client = createClient();
  await client.refresh();
  const restored = client.state.transfers[0];
  assert.equal(restored.id, offer.id);
  assert.equal(restored.offset, offsets[1]);
  assert.ok(restored.offset > offsets[0]);
  assert.equal(client.sources.has(restored.id), false);
  await client.reselect(restored, file);
  const { state } = await uploaded.promise;
  assert.equal(state, "active");
  assert.equal(hashStarted, true);
  assert.equal(batches[0], 262144);
  assert.equal(new Set(offsets).size, offsets.length);
  assert.equal(Math.max(...batches), 16 * 1024 * 1024);
  receipt.resolve(digest);
  assert.equal((await verified.promise).sha256, digest);
  assert.deepEqual(await readFile(path.join(h.destination, file.name)), source);
  assert.deepEqual(notices, []);
});
