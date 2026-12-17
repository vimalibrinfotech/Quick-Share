import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsPromises from "node:fs/promises";
import { readdir, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { harness } from "./harness.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");

// A received file is saved with a hard link, or with a copy where the system refuses links.
// Android refuses them with EACCES (SELinux), other systems with EPERM, EXDEV, ENOTSUP or ENOSYS.
for (const code of ["EACCES", "EPERM", "EXDEV", "ENOTSUP", "ENOSYS", "EOPNOTSUPP"]) {
  test("a received file is still saved by copying when the system refuses hard links with " + code, async (t) => {
    const h = await harness({ listen: false });
    t.after(h.cleanup);
    const attempts = [];
    t.mock.method(fsPromises, "link", async (from, to) => {
      attempts.push(to);
      throw Object.assign(new Error(code + ": the system refuses hard links, link '" + from + "' -> '" + to + "'"), { code });
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const phone = await h.join();
    const bytes = Buffer.from("saved by copying, not by linking");
    const digest = sha(bytes);
    const offer = await h.call("/api/files", phone.token, {
      recipient: "host",
      name: "photo.txt",
      size: bytes.length,
      expected: digest,
    });
    assert.equal(offer.r.status, 201);
    const file = "/api/files/" + offer.body.id;
    await h.call(file + "/action", h.hostToken, { action: "accept" });
    await h.call(file + "/chunk?offset=0", phone.token, undefined, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    const done = await h.call(file + "/finish", phone.token, { sha256: digest });

    assert.equal(done.r.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.state, "verified");
    assert.equal(attempts.length, 1, "a hard link is tried first");
    assert.deepEqual(await readFile(attempts[0]), bytes);
    assert.deepEqual(
      (await readdir(h.destination)).filter((name) => !name.startsWith(".")),
      ["photo.txt"],
    );
  });
}
