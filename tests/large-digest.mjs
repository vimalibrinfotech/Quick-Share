import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { digestFile } from "../public/digest.js";

// Exercise file offsets above 32 bits with the same slice interface as the browser worker.
const size = 5_000_000_003;
const directory = await mkdtemp(path.join(tmpdir(), "vimalshare-large-digest-"));
const filename = path.join(directory, "source.bin");
try {
  const file = await open(filename, "wx+", 0o600);
  try {
    await file.truncate(size);
    const marker = Buffer.from("vimalshare");
    for (const offset of [0, 2 ** 29 - 1, 2 ** 31 - 1, 2 ** 32 - 1, size - marker.length]) {
      await file.write(marker, 0, marker.length, offset);
    }
    const reference = createHash("sha256");
    for await (const chunk of createReadStream(filename, { highWaterMark: 1048576 })) {
      reference.update(chunk);
    }
    const source = {
      size,
      slice(start, end = size) {
        assert.ok(end >= start && end - start <= 1048576);
        return {
          async arrayBuffer() {
            const block = new Uint8Array(end - start);
            let filled = 0;
            while (filled < block.length) {
              const { bytesRead } = await file.read(block, filled, block.length - filled, start + filled);
              assert.ok(bytesRead > 0);
              filled += bytesRead;
            }
            return block.buffer;
          },
        };
      },
    };
    assert.equal(await digestFile(source), reference.digest("hex"));
    console.log("Client and Node SHA-256 matched across " + size + " bytes.");
  } finally {
    await file.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
