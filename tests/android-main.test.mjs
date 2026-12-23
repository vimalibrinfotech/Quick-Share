import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The Android app starts Node with android/node/main.mjs and reads host.json to find the server.
// These tests run it the way the app does: unpacked next to server/ and out/, configured by VELORA_* variables.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function unpackedApp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "velora-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, "app"),
    data = path.join(dir, "data");
  mkdirSync(path.join(app, "out"), { recursive: true });
  writeFileSync(path.join(app, "out", "index.html"), "<title>Fake Velora</title>");
  copyFileSync(path.join(repo, "android/node/main.mjs"), path.join(app, "main.mjs"));
  // "junction": a directory link Windows allows without admin rights; other systems ignore the word.
  symlinkSync(path.join(repo, "server"), path.join(app, "server"), "junction");
  symlinkSync(path.join(repo, "node_modules"), path.join(app, "node_modules"), "junction");
  return { app, data, dir };
}

// The child gets this machine's environment (Windows needs more than PATH for networking), minus
// any Velora settings of the person running the tests.
const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(VELORA_|VIMALSHARE_|PORT$)/.test(name)),
  );

function runMain(t, app, env) {
  const child = spawn(process.execPath, [path.join(app.app, "main.mjs")], {
    env: { ...cleanEnv(), VELORA_DATA: app.data, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  t.after(() => child.kill());
  // host.json of THIS process (the file is trusted only when its pid is the child's).
  const hostInfo = async () => {
    for (let i = 0; i < 200; i++) {
      try {
        const info = JSON.parse(readFileSync(path.join(app.data, "host.json"), "utf8"));
        if (info.pid === child.pid) return info;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("host.json never appeared. Log:\n" + log);
  };
  return { child, hostInfo, exited, log: () => log };
}

test("main.mjs serves the bundled UI, reports where it listens and offers the addresses the app passed", async (t) => {
  const app = unpackedApp(t);
  const main = runMain(t, app, {
    VELORA_PORT: "0",
    VELORA_NAME: "Test phone",
    VELORA_DOWNLOADS: path.join(app.dir, "received"),
    VELORA_ADDRESSES: JSON.stringify([{ label: "wlan0", address: "192.168.43.1" }, { nope: true }]),
  });
  const info = await main.hostInfo();
  assert.ok(info.port > 0);
  assert.match(info.url, new RegExp("^http://127\\.0\\.0\\.1:" + info.port + "/#host=[\\w-]{20,}$"));
  // Windows has no Unix file modes.
  if (process.platform !== "win32")
    assert.equal(statSync(path.join(app.data, "host.json")).mode & 0o777, 0o600);
  assert.ok(!main.log().includes(info.url.split("host=")[1]), "the host token must never be logged");

  const base = "http://127.0.0.1:" + info.port;
  assert.match(await (await fetch(base + "/")).text(), /Fake Velora/);
  assert.equal((await fetch(base + "/api/config")).status, 200);
  const token = info.url.split("host=")[1];
  const invite = await (
    await fetch(base + "/api/invite", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: "{}",
    })
  ).json();
  assert.match(invite.url, /^http:\/\/192\.168\.43\.1:\d+\/#/);
});

test("main.mjs takes any free port when the wanted one is busy", async (t) => {
  const taken = net.createServer();
  await new Promise((r) => taken.listen(0, "0.0.0.0", r));
  t.after(() => taken.close());
  const busy = taken.address().port;
  const app = unpackedApp(t);
  const main = runMain(t, app, { VELORA_PORT: String(busy) });
  const info = await main.hostInfo();
  assert.ok(info.port > 0 && info.port !== busy);
  assert.equal((await fetch("http://127.0.0.1:" + info.port + "/api/config")).status, 200);
});

test("main.mjs replaces an old host.json with the error when the server cannot start", async (t) => {
  const app = unpackedApp(t);
  mkdirSync(app.data, { recursive: true });
  writeFileSync(
    path.join(app.data, "host.json"),
    JSON.stringify({ pid: 1, port: 1, url: "http://127.0.0.1:1/#host=old-secret" }),
  );
  const main = runMain(t, app, { VELORA_PORT: "not-a-port" });
  const info = await main.hostInfo();
  assert.match(info.error, /port/i);
  assert.equal(info.url, undefined);
  assert.equal(await main.exited, 1);
});

test("main.mjs refuses to start without a private data folder", async (t) => {
  const app = unpackedApp(t);
  const main = runMain(t, app, { VELORA_DATA: "" });
  assert.equal(await main.exited, 1);
  assert.match(main.log(), /VELORA_DATA is not set/);
});

test("main.mjs follows addresses.json while it runs, and keeps the last good list when the file breaks", async (t) => {
  const app = unpackedApp(t);
  mkdirSync(app.data, { recursive: true });
  const file = path.join(app.data, "addresses.json");
  // The app writes the file in one step, like this.
  const write = (list) => {
    writeFileSync(file + ".new", JSON.stringify(list));
    renameSync(file + ".new", file);
  };
  write([{ label: "wlan0", address: "10.0.2.15" }]);
  const main = runMain(t, app, { VELORA_PORT: "0", VELORA_ADDRESSES_FILE: file });
  const info = await main.hostInfo();
  const base = "http://127.0.0.1:" + info.port;
  const token = info.url.split("host=")[1];
  const state = async () =>
    (await fetch(base + "/api/state", { headers: { authorization: "Bearer " + token } })).json();
  const invite = async () =>
    (
      await fetch(base + "/api/invite", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: "{}",
      })
    ).json();
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Timed out waiting for " + what + ". Log:\n" + main.log());
  };

  assert.deepEqual((await state()).adapters.map((a) => a.address), ["10.0.2.15"]);

  // The hotspot starts: the app rewrites the file, and Node picks it up without a restart.
  write([
    { label: "ap0", address: "192.168.43.1" },
    { label: "wlan0", address: "10.0.2.15" },
  ]);
  await until(async () => (await state()).address === "192.168.43.1", "the hotspot address");
  assert.deepEqual((await state()).adapters.map((a) => a.address), ["192.168.43.1", "10.0.2.15"]);
  assert.match((await invite()).url, /^http:\/\/192\.168\.43\.1:\d+\/#/);

  // A broken or missing file never empties the list: the last good one stays.
  writeFileSync(file, "{not json");
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual((await state()).adapters.map((a) => a.address), ["192.168.43.1", "10.0.2.15"]);
  rmSync(file);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual((await state()).adapters.map((a) => a.address), ["192.168.43.1", "10.0.2.15"]);

  // The hotspot stops and a good file is written again: that is followed too, and the QR address
  // that was saved falls back to what is left.
  write([{ label: "wlan0", address: "10.0.2.15" }]);
  await until(async () => (await state()).adapters.length === 1, "the hotspot to go away");
  assert.equal((await state()).address, "10.0.2.15");
});

test("main.mjs records guest activity in activity.json and ignores the host's own requests", async (t) => {
  const app = unpackedApp(t);
  mkdirSync(app.data, { recursive: true });
  // A file left by an earlier run must not count as activity of this one.
  writeFileSync(path.join(app.data, "activity.json"), JSON.stringify({ at: 1 }));
  const main = runMain(t, app, { VELORA_PORT: "0", VELORA_ACTIVITY_EVERY_MS: "300" });
  const info = await main.hostInfo();
  const base = "http://127.0.0.1:" + info.port;
  const hostToken = info.url.split("host=")[1];
  const file = path.join(app.data, "activity.json");
  const at = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8")).at;
    } catch {
      return undefined;
    }
  };
  const call = async (p, token, body) =>
    (
      await fetch(base + p, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
    ).json();
  const until = async (check, what) => {
    for (let i = 0; i < 60; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Timed out waiting for " + what + ". Log:\n" + main.log());
  };

  // The host's own screen polls and invites all the time: no activity.
  for (let i = 0; i < 3; i++) await call("/api/state", hostToken);
  const invite = await call("/api/invite", hostToken, {});
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(at(), undefined, "the file of an earlier run is gone and the host's requests write nothing");

  // A guest pairs: that is activity.
  const [group, joinToken] = new URL(invite.url).hash.slice(6).split(".");
  const guest = await (
    await fetch(base + "/api/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group, token: joinToken, name: "Test phone" }),
    })
  ).json();
  await until(() => at() > 1_000_000, "the first activity");
  const first = at();
  assert.ok(Date.now() - first < 5000, "the time is current");

  // Later requests by the guest move it forward, at most every VELORA_ACTIVITY_EVERY_MS.
  await new Promise((r) => setTimeout(r, 400));
  await call("/api/state", guest.token);
  await until(() => at() > first, "a later guest request");
});
