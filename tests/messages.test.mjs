import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

// Load the shipped helpers from lib/messages.ts.
const source = await readFile("lib/messages.ts", "utf8");
const exports = {};
vm.runInNewContext(
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports, URL },
);
const { findCode, findLink, isBlock, isLong, isMarkdown, validMessage, preview, MAX_TEXT } = exports;

test("one-time codes are found in short texts and nothing else", () => {
  for (const [text, code] of [
    ["482913", "482913"],
    ["Your Velora login code is 482913. It expires in 10 minutes.", "482913"],
    ["Use 482 913 to sign in", "482913"],
    ["OTP: 7391", "7391"],
    ["PIN 2026", "2026"],
    ["G-582047 is your Google verification code.", "582047"],
  ])
    assert.equal(findCode(text), code, text);
  for (const text of [
    "Call me on 9876543210",
    "Total ₹1,299.50 at 10:30",
    "See you on 2026-12-16",
    "Happy new year 2026",
    "Codes 1234 and 5678",
    "REDIS_URL=redis://redis:6379",
    "HOST=example.com\nPORT=8080",
    "x".repeat(190) + " 482913 " + "y".repeat(20),
  ])
    assert.equal(findCode(text), "", text);
});

test("links, blocks, previews and message checks", () => {
  assert.equal(
    findLink("Guide: https://example.com/docs?a=1#top)."),
    "https://example.com/docs?a=1#top",
  );
  assert.equal(findLink("no link here"), "");
  assert.equal(isBlock("A=1\nB=2"), true);
  assert.equal(isBlock("API_KEY=abc"), true);
  assert.equal(isBlock("# Database\nDB_HOST=localhost\nDB_PORT=5432\nexport TOKEN=abc"), true);
  assert.equal(isBlock('{\n  "name": "velora",\n  "private": true\n}'), true);
  assert.equal(isBlock("function hi() {\n  return 1;\n}"), true);
  assert.equal(isBlock("just a note"), false);
  // Paragraphs, headings and lists are prose, even with line breaks.
  assert.equal(
    isBlock("# **Agriculture: The Backbone**\n\nAgriculture is one of the oldest occupations. It feeds people.\n\n- Food\n- Jobs"),
    false,
  );
  assert.equal(isBlock("Hi,\nsee you at 5.\nThanks"), false);
  assert.equal(isLong("x".repeat(901)), true);
  assert.equal(isLong("a\n".repeat(20)), true);
  assert.equal(isLong("short"), false);
  assert.equal(isMarkdown("# Title\nBody"), true);
  assert.equal(isMarkdown("Buy:\n- milk\n- eggs"), true);
  assert.equal(isMarkdown("This is **important**"), true);
  assert.equal(isMarkdown("Price is 5 * 3 = 15"), false);
  assert.equal(isMarkdown("#hashtag and plain text"), false);
  const m = { id: "3f2c9a1e-0000-4000-8000-000000000001", from: "owner", to: "guest", text: "hi", secret: false, at: Date.now() };
  assert.equal(validMessage(m), true);
  assert.equal(preview({ ...m, secret: true }), "Secret message");
  assert.equal(validMessage({ ...m, text: "   " }), false);
  assert.equal(validMessage({ ...m, text: "x".repeat(MAX_TEXT + 1) }), false);
  assert.equal(validMessage({ ...m, id: "../../etc" }), false);
  assert.equal(validMessage({ ...m, secret: "yes" }), false);
});
