import { files as fixtureFiles, png as fixturePng } from "./fixtures.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:net";
import { chromium } from "playwright";
import { unzipSync } from "fflate";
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
  await to
    .getByRole("log", { name: "Message history" })
    .getByText(message, { exact: true })
    .waitFor({ timeout: 15000 });
  // Opening Messages from the toast closes it.
  assert.equal(await to.locator(".message-toast").count(), 0);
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
// Files sent together show as one card, named by how many files it holds.
const card = (p, label) => p.getByRole("article", { name: label, exact: true });
const cardStatus = (c, text, timeout = 60000) =>
  c.locator(":scope > .transfer-head > .pill", { hasText: new RegExp("^" + text + "$") }).waitFor({ timeout });
async function until(check, timeout = 30000) {
  for (const end = Date.now() + timeout; !(await check()); ) {
    if (Date.now() > end) throw Error("Timed out waiting for " + check);
    await new Promise((r) => setTimeout(r, 100));
  }
}
// Collects the downloads a click starts.
async function downloads(p, count, click) {
  const got = [];
  const take = (d) => got.push(d);
  p.on("download", take);
  try {
    await click();
    await until(() => got.length >= count);
  } finally {
    p.off("download", take);
  }
  return got;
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
    // A phone's hotspot can start or stop while the dashboard is open. The QR code follows the
    // address list: when the address it was made for is gone it is made again for the one the
    // server offers, and an address the user picked that still exists is never replaced.
    {
      const wifi = { address: "10.0.2.15", label: "wlan0" },
        hotspot = { address: "192.168.43.1", label: "ap0" };
      let addresses = [wifi];
      const h = await harness({ adapters: () => addresses, hostKind: "phone" });
      try {
        const p = await page();
        await p.goto(h.hostUrl);
        await p.getByAltText("Single-use pairing QR code").waitFor();
        const shown = () => p.locator(".join-address").textContent();
        assert.match(await shown(), /^10\.0\.2\.15:/);
        // The Android app hosts, so the screen says phone, and "other device" where a laptop was meant.
        await p.getByText("Host phone", { exact: true }).waitFor();
        assert.match(await p.locator(".join-code").first().textContent(), /on the other device/);
        // Wi-Fi is replaced by the hotspot: no tap, the QR and the list follow.
        addresses = [hotspot];
        await until(async () => /^192\.168\.43\.1:/.test((await shown()) ?? ""), 20000);
        // Both are there again and the user picks Wi-Fi: the choice stays when the list changes.
        addresses = [hotspot, wifi];
        await p.getByRole("button", { name: /^Settings/ }).click();
        const picker = p.getByLabel("Hotspot interface");
        await until(async () => (await picker.locator("option").count()) === 2, 20000);
        await picker.selectOption(wifi.address);
        await p.getByRole("button", { name: /^Workspace/ }).click();
        await until(async () => /^10\.0\.2\.15:/.test((await shown()) ?? ""), 20000);
        addresses = [wifi, hotspot, { address: "172.20.10.1", label: "wlan1" }];
        await new Promise((r) => setTimeout(r, 8000));
        assert.match(await shown(), /^10\.0\.2\.15:/);
        console.log("The QR code follows the phone's addresses and keeps the user's choice.");
      } finally {
        await h.cleanup();
      }
    }
    local = await harness();
    const host = await page(),
      guest = await page();
    await host.goto(local.hostUrl);
    await host.getByAltText("Single-use pairing QR code").waitFor();
    // The desktop app does not say what it is, so the screen keeps saying laptop.
    await host.getByText("Host laptop", { exact: true }).waitFor();
    const invite = await local.call("/api/invite", local.hostToken, {});
    await guest.goto(invite.body.url);
    const outgoing = [
      { name: "phone.bin", mimeType: "application/octet-stream", buffer: bytes },
      { name: "caption.txt", mimeType: "text/plain", buffer: Buffer.from("Sent with phone.bin") },
    ];
    await guest.getByLabel("Choose files to send").setInputFiles(outgoing);
    await guest.getByRole("button", { name: "Send files", exact: true }).click();
    // Sent together, they make one request with one answer. Files that are not photos have
    // no thumbnail: the request shows their names.
    const together = card(host, outgoing.length + " files");
    await together.getByText("phone.bin · caption.txt").waitFor();
    assert.equal(await together.locator(".group-thumb").count(), 0);
    await together.getByRole("button", { name: "Accept all (2)" }).click();
    await cardStatus(together, "Verified");
    for (const file of outgoing)
      assert.deepEqual(await readFile(path.join(local.destination, file.name)), file.buffer);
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
    // The phone accepts three files at once, saves them in one go and checks them in one go.
    const three = ["one", "two", "three"].map((n) => ({
      name: n + ".txt",
      mimeType: "text/plain",
      buffer: Buffer.from("file " + n + " of three"),
    }));
    await host.getByLabel("Choose files to send").setInputFiles(three);
    await host.getByRole("button", { name: "Send files", exact: true }).click();
    const batch = card(guest, "3 files");
    await batch.getByText("one.txt · two.txt · three.txt").waitFor();
    await batch.getByRole("button", { name: "Accept all (3)" }).click();
    await cardStatus(batch, "Ready to download");
    const saved = await downloads(guest, 3, () =>
      batch.getByRole("button", { name: "Save all (3)" }).click(),
    );
    const paths = await Promise.all(saved.map((d) => d.path()));
    assert.deepEqual(
      (await Promise.all(paths.map((p) => readFile(p, "utf8")))).sort(),
      three.map((f) => String(f.buffer)).sort(),
    );
    // The downloads have other names on disk: they are matched by their content.
    await batch.locator('input[aria-label="Select saved files to verify"]').setInputFiles(paths);
    await batch.getByText("Verified 3 of 3", { exact: true }).waitFor();
    await cardStatus(batch, "Verified");
    console.log("Nearby files sent together are accepted, saved and verified at once.");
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
    // The request already shows the photo, before the laptop has accepted anything.
    const request = host.locator("article").filter({ hasText: "chart.png" });
    await until(() =>
      request.locator("img.row-thumb").evaluateAll((imgs) => imgs.length === 1 && imgs[0].complete && imgs[0].naturalWidth > 0),
    );
    assert.match(await request.locator("img.row-thumb").getAttribute("src"), /^data:image\/jpeg;base64,/);
    const photo = await accept(host, "chart.png");
    await photo.getByText("Verified", { exact: true }).waitFor();
    await photo.getByRole("button", { name: "Preview" }).click();
    await previewed(host, "chart.png");
    console.log("Nearby preview of a received photo works.");
    // A file that is not really a picture goes through without a thumbnail.
    await select(guest, "broken.png", Buffer.from("this is not a picture"));
    const broken = await accept(host, "broken.png");
    await broken.getByText("Verified", { exact: true }).waitFor();
    assert.equal(await broken.locator("img.row-thumb").count(), 0);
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
    // The phone sends two photos to everyone: one upload, and each device takes its copy.
    const photos = ["group-1.png", "group-2.png"].map((name) => ({ name, mimeType: "image/png", buffer: fixturePng }));
    const uploads = [];
    guest.on("request", (r) => {
      if (r.method() === "PUT" && r.url().includes("/chunk")) uploads.push(r.url());
    });
    await guest.getByLabel("Receiving device").selectOption("*");
    await guest.getByText("Uploads once:").waitFor();
    await guest.getByLabel("Choose files to send").setInputFiles(photos);
    await guest.getByRole("button", { name: "Send files", exact: true }).click();
    const onLaptop = card(host, "2 photos"),
      onOther = card(laptop, "2 photos");
    // Each device sees both photos on the request before it accepts anything.
    for (const request of [onLaptop, onOther])
      await until(() =>
        request.locator(".group-thumb img").evaluateAll(
          (imgs) =>
            imgs.length === 2 &&
            imgs.every((i) => i.src.startsWith("data:image/jpeg;base64,") && i.complete && i.naturalWidth > 0),
        ),
      );
    await onLaptop.getByRole("button", { name: "Accept all (2)" }).click();
    await cardStatus(onLaptop, "Verified");
    for (const f of photos)
      assert.deepEqual(await readFile(path.join(local.destination, f.name)), f.buffer);
    await onOther.getByRole("button", { name: "Accept all (2)" }).click();
    await cardStatus(onOther, "Ready to download");
    const copies = await downloads(laptop, 2, () =>
      onOther.getByRole("button", { name: "Save all (2)" }).click(),
    );
    const copyPaths = await Promise.all(copies.map((d) => d.path()));
    await onOther.locator('input[aria-label="Select saved files to verify"]').setInputFiles(copyPaths);
    await onOther.getByText("Verified 2 of 2", { exact: true }).waitFor();
    // The phone's one card shows both devices done, and each photo went up once.
    const sent = card(guest, "2 photos to everyone");
    await cardStatus(sent, "Delivered");
    assert.equal(await sent.locator(".fanout-members .member-status.good").count(), 2);
    assert.equal(uploads.length, photos.length);
    console.log("Nearby files sent to everyone go up once and reach every device.");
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
      // One answer for all of them, given while some are still on their way.
      const group = card(b, fixtures.length + " files");
      // The one photo among them is shown on the request; the other files show their names.
      await until(() =>
        group.locator('.group-thumb img[src^="data:image/jpeg"]').evaluateAll(
          (imgs) => imgs.length === 1 && imgs[0].complete && imgs[0].naturalWidth > 0,
        ),
      );
      await group.getByRole("button", { name: "Accept all (" + fixtures.length + ")" }).click();
      await cardStatus(group, "Verified");
      await cardStatus(card(a, fixtures.length + " files"), "Verified");
      await group.getByRole("button", { name: "Preview chart.png" }).click();
      await previewed(b, "chart.png");
      await group.getByRole("button", { name: /^Show files/ }).click();
      for (const f of fixtures) {
        await b
          .locator("article.history-row:not(.group-card)")
          .filter({ hasText: f.name })
          .getByRole("button", { name: "Preview", exact: true })
          .click();
        await previewed(b, f.name);
      }
      // One ZIP holds them all, byte for byte.
      const [zipped] = await downloads(b, 1, () =>
        group.getByRole("button", { name: "Download ZIP" }).click(),
      );
      assert.equal(zipped.suggestedFilename(), "Velora-" + fixtures.length + "-files.zip");
      const archive = unzipSync(await readFile(await zipped.path()));
      assert.deepEqual(Object.keys(archive).sort(), fixtures.map((f) => f.name).sort());
      for (const f of fixtures) assert.deepEqual(Buffer.from(archive[f.name]), f.buffer);
      // Save all writes into one picked folder where the browser offers folder access.
      await b.evaluate(() => {
        window.showDirectoryPicker = async () =>
          (await navigator.storage.getDirectory()).getDirectoryHandle("picked", { create: true });
      });
      await group.getByRole("button", { name: /^Save all/ }).click();
      const folder = () =>
        b.evaluate(async () => {
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("picked", { create: true });
          const out = {};
          // While a file is being written the browser keeps a temporary copy beside it, which
          // can vanish between listing and reading: skip what is not there any more.
          for await (const [name, handle] of dir.entries())
            try {
              out[name] = Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
            } catch (e) {
              if (e.name !== "NotFoundError") throw e;
            }
          return out;
        });
      await until(async () => {
        const got = await folder();
        return fixtures.every((f) => got[f.name]?.length === f.buffer.length);
      });
      const inFolder = await folder();
      for (const f of fixtures) assert.deepEqual(Buffer.from(inFolder[f.name]), f.buffer);
      // Without folder access, each file downloads in turn.
      await b.evaluate(() => {
        window.showDirectoryPicker = undefined;
      });
      const each = await downloads(b, fixtures.length, () =>
        group.getByRole("button", { name: /^Save all/ }).click(),
      );
      assert.deepEqual(
        each.map((d) => d.suggestedFilename()).sort(),
        fixtures.map((f) => f.name).sort(),
      );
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
      previewsChecked: fixtureFiles().length + 3,
      batchesChecked: 3,
      thumbnailsChecked: 4,
      sentToEveryone: 1,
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
