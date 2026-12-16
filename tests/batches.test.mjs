import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

// Load the shipped helpers from lib/batches.ts and lib/client.ts.
async function load(file, context = {}) {
  const exports = {};
  vm.runInNewContext(
    ts.transpileModule(await readFile(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    { exports, ...context },
  );
  return exports;
}
const { validBatch, groupTransfers, summarize, uniqueName } = await load("lib/batches.ts");
// Arrays made inside the vm come from another realm; compare their plain JSON shape.
const plain = (x) => JSON.parse(JSON.stringify(x));
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("a batch must name a UUID, 2 to 1000 files and a byte total", () => {
  assert.deepEqual(plain(validBatch({ id: ID, count: 52, bytes: 312e6, accepted: true })), {
    id: ID,
    count: 52,
    bytes: 312e6,
  });
  for (const bad of [
    null,
    "batch",
    { id: "x", count: 2, bytes: 1 },
    { id: ID.toUpperCase(), count: 2, bytes: 1 },
    { id: ID, count: 1, bytes: 1 },
    { id: ID, count: 1001, bytes: 1 },
    { id: ID, count: 2.5, bytes: 1 },
    { id: ID, count: 2, bytes: -1 },
    { id: ID, count: 2, bytes: 2 ** 60 },
  ])
    assert.equal(validBatch(bad), null, JSON.stringify(bad));
});

const item = (id, created, extra = {}) => ({
  id,
  name: id + ".jpg",
  type: "",
  size: 100,
  sender: "phone",
  recipient: "host",
  state: "offered",
  offset: 0,
  created,
  updated: created,
  sha256: null,
  expected: null,
  ...extra,
});

test("files sent together become one entry where the newest of them stands", () => {
  const batch = { id: ID, count: 3, bytes: 300 };
  // Newest first, as the transfer list is sorted.
  const list = [
    item("c", 6, { batch }),
    item("single", 5),
    item("b", 4, { batch }),
    item("other-sender", 3, { batch, sender: "laptop" }),
    item("a", 2, { batch }),
  ];
  const entries = plain(groupTransfers(list));
  assert.deepEqual(
    entries.map((e) => (e.kind === "one" ? e.t.id : e.items.map((t) => t.id).join(","))),
    ["a,b,c", "single", "other-sender"],
  );
  assert.equal(entries[0].key, "phone:" + ID);
});

test("a batch summary counts files and bytes and names the state", () => {
  const batch = { id: ID, count: 4, bytes: 400 };
  const of = (states, me = "host") =>
    plain(
      summarize(
        states.map((s, i) =>
          item("f" + i, i, { batch, state: s, offset: s === "active" ? 50 : 0 }),
        ),
        me,
        batch,
      ),
    );
  let s = of(["offered", "offered", "offered"]);
  assert.equal(s.status, "Approval needed");
  assert.equal(s.tone, "warn");
  assert.equal(s.expected, 4);
  assert.equal(s.arrived, 3);
  assert.equal(s.total, 400);
  assert.equal(of(["offered", "offered"], "phone").status, "Awaiting approval");
  s = of(["verified", "active", "active", "offered"]);
  assert.equal(s.status, "Transferring");
  assert.equal(s.done, 200);
  assert.equal(of(["paused", "verified", "verified", "verified"]).status, "Paused");
  assert.equal(of(["verified", "verified", "verified"]).status, "Waiting for sender");
  assert.equal(of(["ready", "ready", "verified", "verified"]).status, "Ready to download");
  s = of(["verified", "verified", "verified", "verified"]);
  assert.equal(s.status, "Verified");
  assert.equal(s.tone, "good");
  assert.equal(s.note, "");
  s = of(["verified", "verified", "failed", "cancelled"]);
  assert.equal(s.status, "Verified");
  assert.equal(s.note, "2 verified · 1 failed · 1 cancelled");
  assert.equal(s.total, 200);
  assert.equal(of(["cancelled", "cancelled", "cancelled", "cancelled"]).status, "Cancelled");
  assert.equal(of(["cancelled", "cancelled", "cancelled", "cancelled"]).note, "");
});

test("saved names get a number when one is taken, ignoring case", () => {
  const taken = new Set(["photo.jpg"]);
  assert.equal(uniqueName("Photo.JPG", taken), "Photo (1).JPG");
  assert.equal(uniqueName("photo.jpg", taken), "photo (2).jpg");
  assert.equal(uniqueName(".env", taken), ".env");
  assert.equal(uniqueName(".env", taken), ".env (1)");
  assert.equal(uniqueName("notes", taken), "notes");
  assert.equal(uniqueName("archive.tar.gz", taken), "archive.tar.gz");
  assert.equal(uniqueName("archive.tar.gz", taken), "archive.tar (1).gz");
});

test("ids are random v4 UUIDs even on plain-HTTP pages without crypto.randomUUID", async () => {
  const { uuid } = await load("lib/client.ts", {
    crypto: { getRandomValues: (b) => globalThis.crypto.getRandomValues(b) },
  });
  const ids = new Set(Array.from({ length: 200 }, () => uuid()));
  assert.equal(ids.size, 200);
  for (const id of ids)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(validBatch({ id: uuid(), count: 2, bytes: 0 }), null);
});

test("files sent to everyone become one sender card, while each device sees its own copy", () => {
  const batch = { id: ID, count: 2, bytes: 200 };
  const up = (id, created, extra = {}) =>
    item(id, created, { sender: "phone", recipient: "*", ...extra });
  const to = (id, via, recipient, created, extra = {}) =>
    item(id, created, { sender: "phone", recipient, via, ...extra });
  const list = [
    to("b-tablet", "b", "tablet", 4, { batch }),
    to("b-host", "b", "host", 4, { batch }),
    up("b", 4, { batch }),
    up("single", 3),
    to("single-host", "single", "host", 3),
    to("a-tablet", "a", "tablet", 2, { batch }),
    to("a-host", "a", "host", 2, { batch }),
    up("a", 2, { batch }),
    item("plain", 1, { sender: "phone", recipient: "host" }),
  ];
  const entries = plain(groupTransfers(list, "phone"));
  assert.deepEqual(
    entries.map((e) =>
      e.kind === "fanout"
        ? [e.key, e.carriers.map((t) => t.id).join(","), e.deliveries.map((t) => t.id).sort().join(",")]
        : e.kind === "one"
          ? e.t.id
          : e.items.map((t) => t.id).join(","),
    ),
    [
      ["fan:" + ID, "a,b", "a-host,a-tablet,b-host,b-tablet"],
      ["fan:single", "single", "single-host"],
      "plain",
    ],
  );
  // On the laptop, its copies are ordinary incoming files: one batch card and one row.
  const host = plain(groupTransfers(list.filter((t) => t.recipient === "host"), "host"));
  assert.deepEqual(
    host.map((e) => (e.kind === "batch" ? e.items.map((t) => t.id).join(",") : e.t.id)),
    ["a-host,b-host", "single-host", "plain"],
  );
});
