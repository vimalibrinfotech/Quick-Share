// Transfer smoke test for the Android app on an emulator or a USB-connected phone (debug build).
// It is not part of `npm test`: it needs a device with the app running.
//
//   node tests/android-smoke.mjs [--mb 20] [--port 4350] [--package online.vimalshare.velora]
//
// The laptop talks to the app's server through `adb forward`. It plays the host (the secret host
// token is read from the app's private folder with `run-as`, which only works for debug builds)
// and a guest that joins through an invite, then moves files both ways and compares SHA-256.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, a, i, all) => (a.startsWith("--") ? [...pairs, [a.slice(2), all[i + 1]]] : pairs), []),
);
const pkg = args.package || "online.vimalshare.velora";
const localPort = Number(args.port || 4350);
const megabytes = Number(args.mb || 20);
const CHUNK = 262144; // what the web UI sends per request
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const adb = (...a) => execFileSync("adb", a, { encoding: "utf8", maxBuffer: 1 << 26 }).replace(/\r/g, "").trim();

// host.json is trusted only when it names the app's current process, as the app itself does:
// a file left by an earlier run holds an old secret and a port nobody listens on.
async function readHostInfo() {
  for (let i = 0; i < 60; i++) {
    try {
      const pid = Number(adb("shell", "pidof " + pkg).split(/\s+/)[0]);
      const info = JSON.parse(adb("shell", "run-as " + pkg + " cat files/data/host.json"));
      if (pid && info.pid === pid) return info;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The app is not running, or its server has not reported in. Start the app first.");
}
const hostInfo = await readHostInfo();
if (!hostInfo.url) throw new Error("The server did not start: " + JSON.stringify(hostInfo));
const hostToken = hostInfo.url.split("host=")[1];
const devicePort = hostInfo.port;
adb("forward", "tcp:" + localPort, "tcp:" + devicePort);

// The server only answers the Host header it knows (127.0.0.1:<its port>), so it is set by hand.
function call(path, token, body, { method, headers = {}, raw, bytes } = {}) {
  const payload = bytes ?? (body === undefined ? undefined : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: localPort,
        path,
        method: method || (payload === undefined ? "GET" : "POST"),
        headers: {
          host: "127.0.0.1:" + devicePort,
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(payload !== undefined ? { "content-length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () => {
          const data = Buffer.concat(parts);
          let json;
          if (!raw) try { json = JSON.parse(data.toString()); } catch {}
          resolve({ status: res.statusCode, json, data, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  " + detail : ""));
};

async function upload(file, token, bytes, firstOffset = 0) {
  for (let offset = firstOffset; offset < bytes.length; offset += CHUNK) {
    const r = await call(file + "/chunk?offset=" + offset, token, undefined, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      bytes: bytes.subarray(offset, offset + CHUNK),
    });
    if (r.status !== 200) throw new Error("chunk at " + offset + " failed: " + r.status + " " + r.data);
  }
}

try {
  check("server answers through adb forward", (await call("/api/config")).status === 200);
  const invite = (await call("/api/invite", hostToken, {})).json;
  const [group, joinToken] = new URL(invite.url).hash.slice(6).split(".");
  const guest = (await call("/api/join", "", { group, token: joinToken, name: "Laptop guest" })).json;
  check("a guest joins with the invite", !!guest?.token && !!guest?.device);

  // 1. Guest (laptop) sends to the host (phone): the file lands in Download/Velora, where the user sees it.
  for (const [name, size] of [["smoke-" + megabytes + "mb.bin", megabytes * 1024 * 1024], ["Ünï photo (1).jpg", 300_001]]) {
    const bytes = randomBytes(size);
    const digest = sha(bytes);
    const offer = await call("/api/files", guest.token, { recipient: "host", name, size, expected: digest });
    const file = "/api/files/" + offer.json?.id;
    await call(file + "/action", hostToken, { action: "accept" });
    const started = performance.now();
    await upload(file, guest.token, bytes);
    const done = await call(file + "/finish", guest.token, { sha256: digest });
    const seconds = (performance.now() - started) / 1000;
    check(
      "guest -> phone: " + name + " is verified",
      done.json?.state === "verified",
      done.json?.state === "verified" ? (size / 1048576 / seconds).toFixed(1) + " MB/s over adb" : "HTTP " + done.status + " " + JSON.stringify(done.json),
    );
    // The server may add " (1)" when an earlier run left a file of that name in Downloads.
    const saved = done.json?.savedName || name;
    const where = "/sdcard/Download/Velora/" + saved;
    const stored = adb("shell", "sha256sum '" + where + "'").split(/\s+/)[0];
    check("guest -> phone: the file in the phone's Download/Velora folder has the same SHA-256", stored === digest, saved);
    // Android lists it (the Files app and Gallery read this index).
    let listed = false;
    for (let i = 0; i < 20 && !listed; i++) {
      listed = adb("shell", "content query --uri content://media/external/file --projection _display_name --where \"relative_path='Download/Velora/'\"").includes(saved);
      if (!listed) await new Promise((r) => setTimeout(r, 500));
    }
    check("guest -> phone: Android's media index lists " + saved, listed);
    // The app can still show it: the host previews the file the server saved.
    const preview = await call(file + "/preview", hostToken, undefined, { raw: true });
    check("guest -> phone: the host can preview the saved file", preview.status === 200 && sha(preview.data) === digest);
  }

  // 2. Host (phone) sends to the guest (laptop): the guest downloads it from the phone's disk.
  {
    const size = 5 * 1024 * 1024, bytes = randomBytes(size), digest = sha(bytes), name = "from-phone.bin";
    const offer = await call("/api/files", hostToken, { recipient: guest.device, name, size, expected: digest });
    const file = "/api/files/" + offer.json?.id;
    await call(file + "/action", guest.token, { action: "accept" });
    await upload(file, hostToken, bytes);
    const finished = await call(file + "/finish", hostToken, { sha256: digest });
    check("phone -> guest: the upload is ready", finished.json?.state === "ready");
    const ticket = await call(file + "/ticket", guest.token, {});
    const cookie = String(ticket.headers["set-cookie"]).split(";")[0];
    const body = await call(ticket.json.path, undefined, undefined, { headers: { cookie }, raw: true });
    check("phone -> guest: the download has the same SHA-256", body.status === 200 && sha(body.data) === digest);
    const verified = await call(file + "/verify", guest.token, { sha256: digest });
    check("phone -> guest: the guest verifies it", verified.json?.state === "verified");
  }
} catch (e) {
  check("no unexpected error", false, e.message);
} finally {
  try { adb("forward", "--remove", "tcp:" + localPort); } catch {}
}
const failed = results.filter((ok) => !ok).length;
console.log("\n" + (results.length - failed) + " of " + results.length + " checks passed");
process.exit(failed ? 1 : 0);
