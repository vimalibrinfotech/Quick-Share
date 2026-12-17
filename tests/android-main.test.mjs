import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
