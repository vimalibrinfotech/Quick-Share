import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Downloads the official nodejs-mobile build of Node for Android and unpacks the parts the app
// needs into android/app/libnode/ (git-ignored):
//   bin/<abi>/libnode.so   Node itself, as a library the app loads
//   include/node/          the C++ headers the small JNI glue compiles against
//
//   npm run android:libnode
//
// Only 64-bit ABIs: arm64-v8a for phones and x86_64 for the emulator.
// The checksum is pinned. GitHub publishes no digest for this release, so it was recorded from
// the first download (trust on first use): it stops a later swap, it does not vouch for the
// original.
export const VERSION = "v18.20.4";
export const URL_ZIP =
  "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/" +
  VERSION +
  "/nodejs-mobile-" +
  VERSION +
  "-android.zip";
export const SHA256 = "bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af";
export const ABIS = ["arm64-v8a", "x86_64"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const exists = (file) => stat(file).then(() => true, () => false);

export async function fetchLibnode({ url = URL_ZIP, sha = SHA256, dir, abis = ABIS, log = () => {} }) {
  const stamp = path.join(dir, ".sha256");
  const libs = abis.map((abi) => path.join(dir, "bin", abi, "libnode.so"));
  if (
    (await readFile(stamp, "utf8").catch(() => "")).trim() === sha &&
    (await Promise.all(libs.map(exists))).every(Boolean)
  ) {
    log("libnode " + VERSION + " is already in place.");
    return { downloaded: false };
  }

  log("Downloading " + url);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Download failed: HTTP " + response.status);
  const zip = new Uint8Array(await response.arrayBuffer());
  const actual = sha256(zip);
  if (actual !== sha)
    throw new Error(
      "The download does not match the pinned checksum.\n  expected " + sha + "\n  got      " + actual,
    );

  const wanted = new Set(abis.map((abi) => "bin/" + abi + "/libnode.so"));
  const files = unzipSync(zip, {
    filter({ name }) {
      if (name.startsWith("/") || name.split("/").includes(".."))
        throw new Error("Unsafe path in the libnode zip: " + name);
      return wanted.has(name) || (name.startsWith("include/node/") && !name.endsWith("/"));
    },
  });
  for (const name of wanted)
    if (!files[name]) throw new Error("The libnode zip has no " + name);

  // Write next to the target and swap in at the end, so a failure never leaves a half-filled folder.
  const next = dir + ".new";
  await rm(next, { recursive: true, force: true });
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(next, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    }
    await writeFile(path.join(next, ".sha256"), sha + "\n");
    await rm(dir, { recursive: true, force: true });
    await rename(next, dir);
  } finally {
    await rm(next, { recursive: true, force: true });
  }
  log(Object.keys(files).length + " files unpacked into " + dir);
  return { downloaded: true, files: Object.keys(files).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = path.join(root, "android/app/libnode");
  try {
    await fetchLibnode({ dir, log: console.log });
    for (const abi of ABIS) {
      const size = (await stat(path.join(dir, "bin", abi, "libnode.so"))).size;
      console.log(abi + "/libnode.so " + (size / 1048576).toFixed(1) + " MB");
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
