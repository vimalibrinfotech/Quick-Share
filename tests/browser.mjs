import { files as fixtureFiles, png as fixturePng } from "./fixtures.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:net";
import { chromium } from "playwright";
import { harness } from "./harness.mjs";
import { startRemote } from "../server/remote.mjs";

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
);
const contexts = [];
async function page(pipe = false) {
  const c = await browser.newContext({ acceptDownloads: true });
  contexts.push(c);
  await c.addInitScript(() =>
    Object.defineProperty(window, "showSaveFilePicker", { value: undefined }),
  );
  // Send file blocks through the server pipe even though the local route is direct.
  if (pipe)
    await c.addInitScript(() => localStorage.setItem("velora-pipe", "always"));
  return c.newPage();
}
async function select(p, name, bytes) {
  await p
    .getByLabel("Choose files to send")
    .setInputFiles({
      name,
      mimeType: "application/octet-stream",
      buffer: bytes,
    });
  await p.getByRole("button", { name: "Send files", exact: true }).click();
}
// Sends a text from one page's Messages tab and checks it on the other, which is elsewhere
// in the app: it gets a toast, opens Messages from it, and the sender sees it delivered.
async function text(from, to, message, check) {
  await from.getByRole("button", { name: /^Messages/ }).click();
  await from.getByLabel("Message", { exact: true }).fill(message);
  await from.getByRole("button", { name: "Send message" }).click();
  if (!(await to.getByLabel("Message", { exact: true }).isVisible())) {
    await to.getByText("New message").first().waitFor({ timeout: 15000 });
    await to.getByRole("button", { name: "View", exact: true }).click();
  }
  await to.getByText(message, { exact: true }).waitFor({ timeout: 15000 });
  if (check) await check(to);
  await from.getByLabel("Delivered").last().waitFor({ timeout: 15000 });
}
// Waits for the open preview to show what each kind of file should show.
const previewChecks = {
  "chart.png": (p) =>
    p.waitForFunction(() => document.querySelector(".viewer img")?.naturalWidth > 0),
  "report.pdf": async (p) => {
    await p.locator(".viewer").getByText("Page 1 / 1").waitFor({ timeout: 20000 });
    await p.locator(".viewer .pdf-page.drawn").waitFor({ timeout: 20000 });
  },
  "report.docx": async (p) => {
    await p.locator(".viewer-doc").getByText("Quarterly report").waitFor({ timeout: 20000 });
    assert.equal(await p.locator(".viewer-doc script").count(), 0);
  },
  "budget.xlsx": async (p) => {
    await p.locator(".viewer").getByText("Laptop stand").waitFor();
    await p.locator(".viewer").getByRole("tab", { name: "Notes" }).click();
    await p.locator(".viewer").getByText("Second sheet cell").waitFor();
  },
  "bundle.zip": (p) => p.locator(".viewer").getByText("readme.txt").waitFor(),
  "cities.csv": (p) => p.locator(".viewer").getByText("21,000,000").waitFor(),
  "notes.md": (p) => p.locator(".viewer .md-h1", { hasText: "Trip notes" }).waitFor(),
  "page.html": (p) => p.locator(".viewer-text", { hasText: "<script>" }).waitFor(),
};
async function previewed(p, name) {
  await previewChecks[name](p);
  // Nothing a previewed file contains may run.
  assert.equal(await p.evaluate(() => window.pwned), undefined);
  await p.keyboard.press("Escape");
  await p.locator(".viewer").waitFor({ state: "detached" });
}
async function accept(p, name) {
  const row = p.locator("article").filter({ hasText: name });
  await row.getByRole("button", { name: "Accept", exact: true }).click();
  return row;
}
const bytes = Buffer.alloc(Number(process.env.BROWSER_BYTES || 1048576), 0xab);
let local, publicService;
try {
  if (!process.env.PUBLIC_TEST_ORIGIN) {
    local = await harness();
    const host = await page(),
      guest = await page();
    await host.goto(local.hostUrl);
    await host.getByAltText("Single-use pairing QR code").waitFor();
    const invite = await local.call("/api/invite", local.hostToken, {});
    await guest.goto(invite.body.url);
    const outgoing = [
      { name: "phone.bin", mimeType: "application/octet-stream", buffer: bytes },
      { name: "caption.txt", mimeType: "text/plain", buffer: Buffer.from("Sent with phone.bin") },
    ];
    await guest.getByLabel("Choose files to send").setInputFiles(outgoing);
    await guest.getByRole("button", { name: "Send files", exact: true }).click();
    for (const file of outgoing) await accept(host, file.name);
    for (const file of outgoing) {
      const row = host.locator("article").filter({ hasText: file.name });
      await row.getByText("Verified", { exact: true }).waitFor();
      assert.deepEqual(await readFile(path.join(local.destination, file.name)), file.buffer);
    }
    await select(host, "laptop.bin", bytes);
    const row = await accept(guest, "laptop.bin");
    const download = guest.waitForEvent("download");
    await row.getByRole("button", { name: "Save file" }).click();
    const disk = await (await download).path();
    assert.deepEqual(await readFile(disk), bytes);
    const verificationPicker = row.locator("input[type=file]");
    await verificationPicker.setInputFiles({ name: "other.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(0) });
    const mismatch = row.getByRole("alert");
    await mismatch.waitFor();
    assert.match(await mismatch.textContent(), /size differs/);
    const allowVerification = Promise.withResolvers();
    await guest.route("**/api/files/*/verify", async (route) => {
      await allowVerification.promise;
      await route.continue();
    });
    try {
      await verificationPicker.setInputFiles(disk);
      await row.getByRole("progressbar", { name: "Saved file verification progress" }).waitFor();
      await row.getByText("100% · Comparing checksum…", { exact: true }).waitFor();
    } finally {
      allowVerification.resolve();
    }
    await row.getByText("Verified", { exact: true }).waitFor();
    console.log("Nearby browser transfer verified in both directions.");
    await text(guest, host, "Your code is 482913", (p) =>
      p.getByRole("button", { name: "Copy code" }).first().waitFor(),
    );
    await text(host, guest, "Notes: https://example.com/notes", (p) =>
      p.getByRole("link", { name: "Open" }).first().waitFor(),
    );
    for (const p of [host, guest]) await p.getByRole("button", { name: "Workspace" }).click();
    console.log("Nearby messages delivered in both directions.");
    // The laptop previews a photo the phone sent and it saved.
    await select(guest, "chart.png", fixturePng);
    const photo = await accept(host, "chart.png");
    await photo.getByText("Verified", { exact: true }).waitFor();
    await photo.getByRole("button", { name: "Preview" }).click();
    await previewed(host, "chart.png");
    console.log("Nearby preview of a received photo works.");
    // A second laptop joins by opening the host address and typing the code; the host allows it.
    await host.getByRole("button", { name: "Generate QR" }).click();
    const code = (await host.getByLabel("Join code").innerText()).replace(/\s/g, "");
    assert.match(code, /^\d{6}$/);
    const laptop = await page();
    await laptop.goto(local.base);
    await laptop.getByLabel("Join with code").fill(code);
    await laptop.getByRole("button", { name: "Join", exact: true }).click();
    await host.getByRole("button", { name: "Allow", exact: true }).click();
    const note = Buffer.from("Sent after joining Nearby with a code");
    await select(laptop, "nearby-code.txt", note);
    const joined = await accept(host, "nearby-code.txt");
    await joined.getByText("Verified", { exact: true }).waitFor();
    assert.deepEqual(await readFile(path.join(local.destination, "nearby-code.txt")), note);
    console.log("Nearby join code verified.");
  }
  const port = process.env.PUBLIC_TEST_ORIGIN ? 0 : await freePort();
  const origin = process.env.PUBLIC_TEST_ORIGIN || "http://127.0.0.1:" + port;
  if (!process.env.PUBLIC_TEST_ORIGIN)
    publicService = await startRemote({
      test: true,
      origin,
      bind: "127.0.0.1",
      port,
    });
  const pairs = Number(process.env.BROWSER_PAIRS || 1),
    start = Date.now();
  async function exercise(i, via = "link") {
    const a = await page(via === "pipe"),
      b = await page(via === "pipe");
    await a.goto(origin);
    await a.getByRole("button", { name: "Create link" }).click();
    await a.getByAltText("Single-use pairing QR code").waitFor();
    if (via === "code") {
      // Join by typing the 6-digit code; the link owner must allow the device.
      const code = (await a.getByLabel("Join code").innerText()).replace(/\s/g, "");
      assert.match(code, /^\d{6}$/);
      await b.goto(origin);
      await b.getByLabel("Join with code").fill(code);
      await b.getByRole("button", { name: "Join", exact: true }).click();
      await a.getByRole("button", { name: "Allow", exact: true }).click();
    } else {
      const url = await a.evaluate(
        () => JSON.parse(sessionStorage.getItem("velora-room")).url,
      );
      await b.goto(url);
    }
    await a
      .getByText("Peer connected", { exact: true })
      .first()
      .waitFor({ timeout: 45000 });
    if (via === "pipe")
      for (const p of [a, b])
        await p.getByText("Fast relay", { exact: true }).first().waitFor({ timeout: 15000 });
    for (const [sender, receiver, direction] of [
      [a, b, "out"],
      [b, a, "back"],
    ]) {
      const name = "remote-" + i + "-" + direction + ".bin";
      await select(sender, name, bytes);
      const row = await accept(receiver, name);
      await row
        .getByText("Verified", { exact: true })
        .waitFor({ timeout: 120000 });
      const download = receiver.waitForEvent("download");
      await row.getByRole("button", { name: "Save file" }).click();
      const file = await (await download).path();
      assert.deepEqual(await readFile(file), bytes);
    }
    if (via === "link") {
      await text(a, b, "Login code 482913", (p) =>
        p.getByRole("button", { name: "Copy code" }).first().waitFor(),
      );
      await text(b, a, "Guide: https://example.com/guide", (p) =>
        p.getByRole("link", { name: "Open" }).first().waitFor(),
      );
      // Previews: the sender checks a chosen file before sending, the receiver opens each one.
      for (const p of [a, b]) await p.getByRole("button", { name: "Workspace" }).click();
      const fixtures = fixtureFiles();
      await a.getByLabel("Choose files to send").setInputFiles(fixtures);
      await a.getByRole("button", { name: "Preview chart.png" }).click();
      await previewed(a, "chart.png");
      await a.getByRole("button", { name: "Send files", exact: true }).click();
      for (const f of fixtures) {
        const row = await accept(b, f.name);
        await row.getByText("Verified", { exact: true }).waitFor({ timeout: 60000 });
      }
      for (const f of fixtures) {
        await b.locator("article").filter({ hasText: f.name }).getByRole("button", { name: "Preview" }).click();
        await previewed(b, f.name);
      }
    }
  }
  await Promise.all([
    ...Array.from({ length: pairs }, (_, i) => exercise(i)),
    exercise(pairs, "code"),
    exercise(pairs + 1, "pipe"),
  ]);
  console.log(
    JSON.stringify({
      verifiedRtcPairs: pairs + 2,
      joinedByCode: 1,
      viaServerPipe: 1,
      textsDelivered: pairs * 2 + 2,
      previewsChecked: fixtureFiles().length + 2,
      bytesEachDirection: bytes.length,
      elapsedSeconds: (Date.now() - start) / 1000,
    }),
  );
} finally {
  await Promise.all(contexts.map((c) => c.close()));
  await browser.close();
  await local?.cleanup();
  await publicService?.close();
}
