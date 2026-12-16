import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { zip } from "./fixtures.mjs";

// Load the shipped helpers from lib/preview.ts. The DOM-based readers (Excel, Word
// sanitising) are exercised in the browser suite.
const require = createRequire(import.meta.url);
const exports = {};
vm.runInNewContext(
  ts.transpileModule(await readFile("lib/preview.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports, require, TextDecoder },
);
const { kindOf, extension, parseCsv, cellIndex, columnName, listZip, streams } = exports;
// Arrays made inside the vm come from another realm; compare their plain JSON shape.
const plain = (x) => JSON.parse(JSON.stringify(x));

test("files are previewed by extension first, then by type", () => {
  for (const [name, type, kind] of [
    ["Photo.JPG", "", "image"],
    ["scan.heic", "image/heic", "none"],
    ["icon.svg", "", "image"],
    ["clip.mov", "", "video"],
    ["song.m4a", "", "audio"],
    ["Invoice.pdf", "", "pdf"],
    ["README.md", "", "markdown"],
    ["data.json", "", "json"],
    ["sheet.tsv", "", "csv"],
    ["index.html", "text/html", "text"],
    [".env", "", "text"],
    ["deploy.sh", "", "text"],
    ["Report.docx", "", "docx"],
    ["old.doc", "application/msword", "none"],
    ["book.xlsx", "", "xlsx"],
    ["slides.pptx", "", "none"],
    ["backup.zip", "", "zip"],
    ["noext", "image/png", "image"],
    ["mystery", "application/octet-stream", "none"],
  ])
    assert.equal(kindOf(name, type), kind, name);
  assert.equal(extension("archive.tar.gz"), "gz");
  assert.equal(extension(".gitignore"), "gitignore");
  assert.equal(streams("video"), true);
  assert.equal(streams("pdf"), false);
});

test("CSV keeps quoted separators, quotes and line breaks", () => {
  assert.deepEqual(plain(parseCsv('a,b\n"x, y","he said ""hi"""\r\n"multi\nline",2')), [
    ["a", "b"],
    ["x, y", 'he said "hi"'],
    ["multi\nline", "2"],
  ]);
  assert.deepEqual(plain(parseCsv("a\tb\n1\t2", "\t")), [["a", "b"], ["1", "2"]]);
  assert.equal(parseCsv("x\n".repeat(900)).length, 500);
});

test("spreadsheet references and zip listings", () => {
  assert.deepEqual([...cellIndex("B12")], [11, 1]);
  assert.deepEqual([...cellIndex("AA1")], [0, 26]);
  assert.equal(cellIndex("12B"), null);
  assert.deepEqual(plain([0, 25, 26, 27, 701, 702].map(columnName)), ["A", "Z", "AA", "AB", "ZZ", "AAA"]);
  const listed = listZip(new Uint8Array(zip()));
  assert.equal(listed.count, 3);
  assert.deepEqual(
    plain(listed.entries.map((e) => [e.name, e.folder])),
    [["docs/", true], ["docs/readme.txt", false], ["photo.png", false]],
  );
  assert.equal(listed.entries[1].size, 7);
});
