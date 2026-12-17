import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { validThumb as serverValidThumb } from "../server/inbox.mjs";

// Load the shipped helper from lib/thumb.ts. Drawing needs a browser: the browser suite covers it.
const exports = {};
vm.runInNewContext(
  ts.transpileModule(await readFile("lib/thumb.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports },
);
const { validThumb, THUMB_CHARS, THUMBS_PER_REQUEST } = exports;
const b64 = (n) => "A".repeat(n);

test("only small JPEG, PNG and WebP data URLs are accepted as thumbnails", () => {
  for (const type of ["jpeg", "png", "webp"]) {
    const url = "data:image/" + type + ";base64," + b64(400) + "==";
    assert.equal(validThumb(url), url);
    assert.equal(serverValidThumb(url), url);
  }
  const edge = "data:image/jpeg;base64,";
  assert.equal(validThumb(edge + b64(THUMB_CHARS - edge.length)).length, THUMB_CHARS);
  assert.equal(THUMBS_PER_REQUEST, 6);
});

test("anything that could be more than a small picture is refused", () => {
  const ok = "data:image/jpeg;base64,/9j/4AAQ";
  assert.equal(validThumb(ok), ok);
  const refused = [
    "data:image/svg+xml;base64," + b64(40),
    "data:image/gif;base64," + b64(40),
    "data:text/html;base64," + b64(40),
    "data:application/javascript;base64," + b64(40),
    "javascript:alert(1)",
    "https://example.com/photo.jpg",
    "data:image/jpeg;base64,",
    "data:image/jpeg;charset=utf-8;base64," + b64(40),
    "data:image/jpeg;base64," + b64(40) + "\n",
    "data:image/jpeg;base64," + b64(20) + " " + b64(20),
    "data:image/jpeg;base64," + b64(20) + "<script>",
    "data:image/jpeg;base64," + b64(20) + '"onerror="x',
    "data:image/jpeg;base64," + b64(40) + "===",
    "data:image/jpeg;base64," + b64(THUMB_CHARS),
    "x" + ok,
    " " + ok,
  ];
  for (const bad of refused) {
    assert.equal(validThumb(bad), undefined, JSON.stringify(bad).slice(0, 70));
    assert.equal(serverValidThumb(bad), undefined, JSON.stringify(bad).slice(0, 70));
  }
  for (const odd of [undefined, null, 42, {}, [], ["data:image/png;base64,AAAA"]])
    assert.equal(validThumb(odd), undefined);
});
