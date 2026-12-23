// The first file Node runs inside the Android app. It starts the same Nearby server the desktop
// app uses and tells the Kotlin side where to find it.
//
// Layout in the unpacked app bundle: this file sits next to server/ and out/, which is why
// `npm run android:assets` copies it to the root of velora-app.zip.
//
// Kotlin sets these environment variables before starting Node:
//   VELORA_DATA       private folder for pairing data and host.json (required)
//   VELORA_DOWNLOADS  folder where received files are placed
//   VELORA_NAME       how this phone is shown to other devices
//   VELORA_ROOT       the unpacked bundle (default: the folder of this file)
//   VELORA_ADDRESSES  JSON [{ "label": "wlan0", "address": "192.168.43.1" }, ...]: the phone's
//                     addresses when Node starts; when it is missing the server asks the system itself
//   VELORA_ADDRESSES_FILE  file with the same JSON, which the app rewrites whenever the phone's
//                     addresses change (a hotspot starts or stops). Node follows it without a restart.
//   VELORA_PORT       default 4242; if it is taken, any free port is used instead
//   VELORA_ACTIVITY_EVERY_MS  how often activity.json may be written (default 5000)
//
// While devices use the server, activity.json ({ "at": <time in ms> }) is kept up to date in
// VELORA_DATA. The app stops sharing when nothing has happened for a long time. Only guests and
// transfers count; the phone's own screen is polling all the time.
//
// When the server is up (or has failed), host.json is written to VELORA_DATA:
//   { "pid": <this process>, "port": 4242, "url": "http://127.0.0.1:4242/#host=<secret>" }
//   { "pid": <this process>, "error": "message" }
// The url carries the host token, so it is never printed to the log.
import path from "node:path";
import { networkInterfaces } from "node:os";
import { rmSync, statSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startLocal } from "./server/local.mjs";
import { saveJSON } from "./server/util.mjs";

const env = process.env;
const root = env.VELORA_ROOT || path.dirname(fileURLToPath(import.meta.url));
const data = env.VELORA_DATA;
if (!data) {
  console.error("VELORA_DATA is not set.");
  process.exit(1);
}
const hostFile = path.join(data, "host.json");
const activityFile = path.join(data, "activity.json");
const report = (info) => saveJSON(hostFile, { pid: process.pid, ...info });

// Keeps only well-formed entries of a list of { label, address }.
function cleanList(list) {
  if (!Array.isArray(list)) return undefined;
  return list
    .filter((a) => typeof a?.address === "string")
    .map((a) => ({ label: String(a.label || "Wi-Fi"), address: a.address }));
}

// The server asks for this list on every request, so the file is looked at most once a second
// and read only when it changed. A missing or broken file keeps the last good list.
function addressList() {
  let last = (() => {
    try {
      return cleanList(JSON.parse(env.VELORA_ADDRESSES));
    } catch {
      return undefined;
    }
  })();
  const file = env.VELORA_ADDRESSES_FILE;
  if (!file) return last && (() => last);
  let checked = 0,
    seen = "";
  return () => {
    const now = Date.now();
    if (now - checked < 1000) return last;
    checked = now;
    try {
      const info = statSync(file);
      const signature = info.mtimeMs + ":" + info.size;
      if (signature !== seen) {
        const list = cleanList(JSON.parse(readFileSync(file, "utf8")));
        seen = signature;
        if (list) last = list;
      }
    } catch {
      // missing, half-written or not JSON: keep what we had
    }
    return last;
  };
}

const adapters = addressList();

// Called by the server whenever a guest does something or a transfer moves.
const activityEvery = Number(env.VELORA_ACTIVITY_EVERY_MS || 5000);
let lastActivity = 0;
function onActivity() {
  const now = Date.now();
  if (now - lastActivity < activityEvery) return;
  lastActivity = now;
  try {
    saveJSON(activityFile, { at: now });
  } catch {}
}

async function start(port) {
  return startLocal({
    webRoot: path.join(root, "out"),
    port,
    data,
    destination: env.VELORA_DOWNLOADS || undefined,
    name: env.VELORA_NAME || undefined,
    adapters,
    onActivity,
    hostKind: "phone", // the web screen says "phone" instead of "laptop"
  });
}

try {
  // Android 11 and later can refuse os.networkInterfaces(); the log tells which case this phone is.
  try {
    networkInterfaces();
    console.log("The system network list is available.");
  } catch (e) {
    console.log("The system network list is refused (" + (e.code || e.message) + "); using the app's addresses.");
  }
  // A host.json left by an earlier run holds an old secret, and its activity.json an old time.
  rmSync(hostFile, { force: true });
  rmSync(activityFile, { force: true });
  const wanted = Number(env.VELORA_PORT || 4242);
  const service = await start(wanted).catch((e) => {
    if (e.code !== "EADDRINUSE") throw e;
    console.error("Port " + wanted + " is busy, using a free one.");
    return start(0);
  });
  report({ port: service.port, url: service.hostUrl });
  console.log("Velora Nearby server is listening on port " + service.port);
} catch (e) {
  console.error("Velora Nearby server could not start:", e.stack || e);
  try {
    report({ error: String(e.message || e) });
  } catch {}
  process.exit(1);
}
