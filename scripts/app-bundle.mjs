import { cp, copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

// The files Nearby needs on a device: the local server, the built web UI (`out/`), and the
// few packages the server loads at run time. The desktop app and the Android app both bundle
// exactly this folder, so they cannot drift apart. `root` is the project folder, `app` the
// empty folder to fill. Run `npm run build` first so that `out/` exists.
export async function assembleApp(root, app) {
  const seen = new Set();
  async function include(name, from) {
    const require = createRequire(path.join(from, "package.json"));
    const search = require.resolve.paths(name) || [];
    let dir, manifest;
    for (const ancestor of search) {
      try {
        dir = path.join(ancestor, name);
        manifest = JSON.parse(
          await readFile(path.join(dir, "package.json"), "utf8"),
        );
        break;
      } catch {}
    }
    if (!manifest) throw Error("Missing runtime dependency " + name);
    if (seen.has(dir)) return;
    seen.add(dir);
    const relative = path.relative(root, dir);
    if (!relative.startsWith("node_modules" + path.sep))
      throw Error("Runtime dependency outside the project.");
    const target = path.join(app, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(dir, target, {
      recursive: true,
      filter: (p) => p === dir || path.basename(p) !== "node_modules",
    });
    for (const child of Object.keys(manifest.dependencies || {}))
      await include(child, dir);
  }
  await mkdir(path.join(app, "server"), { recursive: true });
  for (const name of ["local", "http", "inbox", "util"])
    await copyFile(
      path.join(root, "server", name + ".mjs"),
      path.join(app, "server", name + ".mjs"),
    );
  await cp(path.join(root, "out"), path.join(app, "out"), { recursive: true });
  for (const name of ["qrcode-terminal", "socket.io"])
    await include(name, root);
}
