import { mkdtemp, readdir, readFile, writeFile, mkdir, rename, rm, stat, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { assembleApp } from "./app-bundle.mjs";

// Packs the Nearby server and web UI into one zip that the Android app carries as an asset and
// unpacks into its own folder on first run. One zip instead of loose files because Android's
// asset packer skips folders that start with an underscore (Next.js's `_next`), and because
// the Node server needs real files on disk anyway.
//
//   npm run build && npm run android:assets
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, "android/app/src/main/assets/velora-app.zip");

async function walk(dir, base = dir, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file, base, found);
    else found.push(path.relative(base, file).split(path.sep).join("/"));
  }
  return found;
}

try {
  await stat(path.join(root, "out/index.html"));
} catch {
  console.error("The web UI is not built yet. Run `npm run build` first.");
  process.exit(1);
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "velora-android-"));
try {
  const app = path.join(tmp, "app");
  await assembleApp(root, app);
  // The file Node runs first inside the app. Only the Android bundle has it, not the desktop app.
  await copyFile(path.join(root, "android/node/main.mjs"), path.join(app, "main.mjs"));
  // Sorted names and one fixed timestamp: the same input always gives the same bytes, so the
  // app can tell by the zip's SHA-256 whether it has to unpack again.
  const mtime = new Date(2000, 0, 1, 0, 0, 0);
  const entries = {};
  for (const name of (await walk(app)).sort())
    entries[name] = [new Uint8Array(await readFile(path.join(app, name))), { level: 9, mtime }];
  const zip = zipSync(entries);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target + ".partial", zip);
  await rename(target + ".partial", target);
  const sha = createHash("sha256").update(zip).digest("hex");
  console.log(
    Object.keys(entries).length + " files, " + (zip.length / 1e6).toFixed(2) + " MB",
    "\n" + path.relative(root, target),
    "\nsha256 " + sha,
  );
} finally {
  await rm(tmp, { recursive: true, force: true });
}
