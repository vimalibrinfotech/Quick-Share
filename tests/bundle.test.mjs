import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { assembleApp } from "../scripts/app-bundle.mjs";

// A small stand-in project, so the test does not need a built `out/` or the real node_modules.
async function fakeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), "velora-bundle-test-"));
  const put = async (file, text = "x") => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  };
  for (const name of ["local", "http", "inbox", "util", "remote", "pipe"])
    await put("server/" + name + ".mjs", "// " + name);
  await put("out/index.html", "<html></html>");
  await put("out/_next/static/app.js", "// next");
  const pkg = (name, dependencies = {}) =>
    put("node_modules/" + name + "/package.json", JSON.stringify({ name, dependencies }));
  await pkg("socket.io", { "engine.io": "1" });
  await pkg("engine.io");
  await pkg("qrcode-terminal");
  await pkg("ioredis"); // used only by the remote server: must not be bundled
  await put("node_modules/socket.io/lib/index.js", "// socket.io");
  // A package's own nested node_modules is skipped: each dependency is copied on its own.
  await put("node_modules/engine.io/node_modules/inner/package.json", "{}");
  return root;
}

async function files(dir, base = dir) {
  const found = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) found.push(...(await files(p, base)));
    else found.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return found.sort();
}

test("the bundle holds the local server, the web UI and only the packages the server needs", async () => {
  const root = await fakeProject();
  const app = path.join(root, "bundle");
  try {
    await assembleApp(root, app);
    const list = await files(app);
    for (const wanted of [
      "server/local.mjs",
      "server/http.mjs",
      "server/inbox.mjs",
      "server/util.mjs",
      "out/index.html",
      "out/_next/static/app.js",
      "node_modules/socket.io/package.json",
      "node_modules/socket.io/lib/index.js",
      "node_modules/engine.io/package.json",
      "node_modules/qrcode-terminal/package.json",
    ])
      assert.ok(list.includes(wanted), wanted + " should be bundled");
    assert.ok(!list.includes("server/remote.mjs"), "the remote server stays out");
    assert.ok(!list.includes("server/pipe.mjs"), "the remote pipe stays out");
    assert.ok(!list.some((f) => f.startsWith("node_modules/ioredis/")), "ioredis stays out");
    assert.ok(
      !list.some((f) => f.includes("/node_modules/")),
      "nested node_modules are not copied: " + list.filter((f) => f.includes("/node_modules/")),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing runtime package stops the bundle instead of shipping a broken app", async () => {
  const root = await fakeProject();
  try {
    await rm(path.join(root, "node_modules/engine.io"), { recursive: true });
    await assert.rejects(assembleApp(root, path.join(root, "bundle")), /Missing runtime dependency engine\.io/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a package found outside the project's own node_modules is refused", async () => {
  const outer = await mkdtemp(path.join(os.tmpdir(), "velora-bundle-outer-"));
  try {
    // The package exists only in a parent folder, so Node resolves it from outside the project.
    await mkdir(path.join(outer, "node_modules/socket.io"), { recursive: true });
    await writeFile(path.join(outer, "node_modules/socket.io/package.json"), "{}");
    await mkdir(path.join(outer, "node_modules/qrcode-terminal"), { recursive: true });
    await writeFile(path.join(outer, "node_modules/qrcode-terminal/package.json"), "{}");
    const root = path.join(outer, "project");
    await mkdir(path.join(root, "server"), { recursive: true });
    for (const name of ["local", "http", "inbox", "util"])
      await writeFile(path.join(root, "server", name + ".mjs"), "//");
    await mkdir(path.join(root, "out"), { recursive: true });
    await writeFile(path.join(root, "out/index.html"), "<html></html>");
    assert.ok(!existsSync(path.join(root, "node_modules")));
    await assert.rejects(assembleApp(root, path.join(outer, "bundle")), /outside the project/);
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});
