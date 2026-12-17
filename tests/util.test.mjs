import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { interfaces, saveJSON } from "../server/util.mjs";

const entry = (address, extra = {}) => ({
  address,
  family: "IPv4",
  internal: false,
  ...extra,
});

test("interfaces keeps private IPv4 addresses and drops the rest", () => {
  const found = interfaces(() => ({
    lo: [entry("127.0.0.1", { internal: true })],
    wlan0: [
      entry("192.168.43.1"),
      entry("fe80::1", { family: "IPv6" }),
      entry("8.8.8.8"),
    ],
    eth0: [entry("10.1.2.3"), entry("172.20.0.5"), entry("172.32.0.5")],
    odd: undefined,
  }));
  assert.deepEqual(found, [
    { label: "wlan0", address: "192.168.43.1" },
    { label: "eth0", address: "10.1.2.3" },
    { label: "eth0", address: "172.20.0.5" },
  ]);
});

test("interfaces returns an empty list when the system refuses to list networks", () => {
  // Android 11 and later can fail with "uv_interface_addresses returned Unknown system error 13".
  const denied = () => {
    throw Object.assign(new Error("uv_interface_addresses returned Unknown system error 13"), {
      code: "ERR_SYSTEM_ERROR",
    });
  };
  assert.deepEqual(interfaces(denied), []);
});

test("saveJSON writes private, complete files and syncs them to disk before the rename", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "velora-save-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "nested", "devices.json");
  const calls = [];
  const fsync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, "fsyncSync", (fd) => {
    calls.push("fsync");
    return fsync(fd);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    calls.push("rename");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  saveJSON(file, { a: 1 });
  assert.deepEqual(calls, ["fsync", "rename"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  // Windows has no Unix file modes.
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(file)), ["devices.json"]);

  saveJSON(file, { a: 2, long: "x".repeat(1000) });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).a, 2);
  saveJSON(file, { a: 3 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 3 });
});
