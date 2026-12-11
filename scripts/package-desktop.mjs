import {
  cp,
  copyFile,
  readFile,
  writeFile,
  mkdir,
  chmod,
  mkdtemp,
  rename,
  rm,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  release = path.join(root, "release");
const tmp = await mkdtemp(path.join(os.tmpdir(), "vimalshare-package-")),
  app = path.join(tmp, "VimalShare");
const electron = process.argv.includes("--electron");
async function packageDeps() {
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
  for (const name of ["qrcode-terminal", "socket.io"])
    await include(name, root);
}
try {
  await mkdir(release, { recursive: true });
  await mkdir(path.join(app, "server"), { recursive: true });
  for (const name of ["local", "http", "inbox", "util"])
    await copyFile(
      path.join(root, "server", name + ".mjs"),
      path.join(app, "server", name + ".mjs"),
    );
  await cp(path.join(root, "out"), path.join(app, "out"), { recursive: true });
  await packageDeps();
  await copyFile(
    path.join(root, "desktop/icon.png"),
    path.join(app, "icon.png"),
  );
  if (electron) {
    await copyFile(
      path.join(root, "desktop/main.cjs"),
      path.join(app, "main.cjs"),
    );
    await writeFile(
      path.join(app, "package.json"),
      JSON.stringify({
        name: "vimalshare",
        version: JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
          .version,
        description: "Private file sharing",
        author: "VimalShare",
        main: "main.cjs",
      }),
    );
    // electron-builder runs in a separate tool directory so CLI users do not install a desktop runtime.
    const tools = path.join(tmp, "tools");
    await mkdir(tools);
    await writeFile(
      path.join(tools, "package.json"),
      JSON.stringify({
        private: true,
        devDependencies: { electron: "45.6.2", "electron-builder": "26.8.1" },
      }),
    );
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npm, ["install", "--no-audit", "--no-fund"], {
      cwd: tools,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    const { build, Platform } = createRequire(path.join(tools, "package.json"))(
      "electron-builder",
    );
    await build({
      projectDir: app,
      targets: (process.platform === "win32"
        ? Platform.WINDOWS
        : Platform.LINUX
      ).createTarget(process.platform === "win32" ? "nsis" : "AppImage"),
      config: {
        appId: "online.vimalshare.desktop",
        productName: "VimalShare",
        electronVersion: "45.6.2",
        asar: false,
        npmRebuild: false,
        files: ["**/*"],
        extraResources: [
          { from: path.join(app, "node_modules"), to: "app/node_modules" },
        ],
        directories: { output: release },
        // Fixed names keep the website's .../releases/latest/download/<name> links stable.
        nsis: { artifactName: "VimalShare-Setup-x64.${ext}" },
        appImage: { artifactName: "VimalShare-x86_64.${ext}" },
        linux: { icon: "icon.png", category: "Network" },
      },
    });
  } else {
    await copyFile(path.join(root, "README.md"), path.join(app, "README.md"));
    await cp(path.join(root, "docs"), path.join(app, "docs"), { recursive: true });
    await copyFile(path.join(root, ".env.example"), path.join(app, ".env.example"));
    await copyFile(
      path.join(root, "desktop/portable.mjs"),
      path.join(app, "launch.mjs"),
    );
    if (process.platform === "linux") {
      const batch = await readFile(
        path.join(root, "desktop/VimalShare.cmd"),
        "utf8",
      );
      await writeFile(
        path.join(app, "VimalShare.cmd"),
        batch.replace(/\r?\n/g, "\r\n"),
      );
      const archive = "VimalShare-windows-x64.zip";
      execFileSync("zip", ["-qr", archive, "VimalShare"], { cwd: tmp, stdio: "inherit" });
      await copyFile(path.join(tmp, archive), path.join(release, archive + ".partial"));
      await rename(path.join(release, archive + ".partial"), path.join(release, archive));
      await rm(path.join(app, "VimalShare.cmd"));
    }
    if (process.platform !== "linux") throw Error("Use --electron on Windows.");
    await copyFile(process.execPath, path.join(app, "node"));
    await chmod(path.join(app, "node"), 0o755);
    await copyFile(
      path.resolve(path.dirname(process.execPath), "../LICENSE"),
      path.join(app, "NODE-LICENSE"),
    ).catch(async () => {
      await copyFile(
        "/usr/share/doc/nodejs/copyright",
        path.join(app, "NODE-LICENSE"),
      );
    });
    await writeFile(
      path.join(app, "VimalShare"),
      '#!/bin/sh\ncd -- "$(dirname -- "$0")" || exit 1\nexec ./node --env-file-if-exists=.env ./launch.mjs\n',
      { mode: 0o755 },
    );
    const archive = path.join(release, "VimalShare-linux-" + process.arch + ".tar.gz");
    execFileSync("tar", ["-czf", archive + ".partial", "-C", tmp, "VimalShare"], { stdio: "inherit" });
    await rename(archive + ".partial", archive);
    const sums = [];
    for (const name of [path.basename(archive), "VimalShare-windows-x64.zip"]) {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(path.join(release, name))) digest.update(chunk);
      sums.push(digest.digest("hex") + "  " + name);
    }
    await writeFile(path.join(release, "SHA256SUMS.partial"), sums.join("\n") + "\n");
    await rename(path.join(release, "SHA256SUMS.partial"), path.join(release, "SHA256SUMS"));
  }
  console.log("Output:", release);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
