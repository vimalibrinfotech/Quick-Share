import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { harness } from "./harness.mjs";
const chunkSize = Number(process.env.CHUNK_BYTES || 262144);
const h = await harness({ chunkSize });
try {
  const peer = await h.join(),
    b = randomBytes(chunkSize);
  for (const size of (process.env.BENCH_SIZES || "100000000")
    .split(",")
    .map(Number)) {
    const digest = createHash("sha256");
    for (let i = 0; i < size; i += chunkSize)
      digest.update(b.subarray(0, Math.min(chunkSize, size - i)));
    const expected = digest.digest("hex"),
      name = "benchmark-" + size + ".bin";
    const offered = await h.call("/api/files", peer.token, {
      name,
      recipient: "host",
      size,
      expected,
    });
    assert.equal(offered.r.status, 201);
    const url = "/api/files/" + offered.body.id;
    assert.equal(
      (await h.call(url + "/action", h.hostToken, { action: "accept" })).body
        .state,
      "active",
    );
    const start = performance.now();
    let peak = process.memoryUsage().rss;
    for (let i = 0; i < size; i += chunkSize) {
      const bytes = b.subarray(0, Math.min(size - i, chunkSize));
      const result = await h.call(
        url + "/chunk?offset=" + i,
        peer.token,
        undefined,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: bytes,
        },
      );
      assert.equal(result.body.offset, i + bytes.length);
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    const uploaded = performance.now();
    assert.equal(
      (await h.call(url + "/finish", peer.token, { sha256: expected })).body
        .state,
      "verified",
    );
    console.log(
      JSON.stringify({
        bytes: size,
        chunkBytes: chunkSize,
        uploadMBps: Number((size / (uploaded - start) / 1000).toFixed(1)),
        verifiedSeconds: Number(
          ((performance.now() - start) / 1000).toFixed(2),
        ),
        peakProcessMiB: Math.round(peak / 1048576),
      }),
    );
    await rm(path.join(h.destination, name));
  }
} finally {
  await h.cleanup();
}
