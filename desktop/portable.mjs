import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { startLocal } from "./server/local.mjs";
const base = path.dirname(fileURLToPath(import.meta.url));
const windows = process.platform === "win32";
const run = promisify(execFile);
async function pickFolder() {
  if (windows) {
    const script =
      "Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.FolderBrowserDialog; if($picker.ShowDialog() -eq 'OK'){ [Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output $picker.SelectedPath }; $picker.Dispose()";
    return (
      (
        await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script])
      ).stdout.trim() || null
    );
  }
  try {
    return (
      (
        await run("zenity", [
          "--file-selection",
          "--directory",
          "--title=Velora receive folder",
        ])
      ).stdout.trim() || null
    );
  } catch (e) {
    if (e.code === 1) return null;
    throw Object.assign(
      Error(
        "Install zenity to use the folder picker, or set VELORA_DOWNLOADS.",
      ),
      { status: 409 },
    );
  }
}
const service = await startLocal({
  webRoot: path.join(base, "out"),
  port: Number(process.env.PORT || 4242),
  data: process.env.VELORA_DATA ?? process.env.VIMALSHARE_DATA,
  destination: process.env.VELORA_DOWNLOADS ?? process.env.VIMALSHARE_DOWNLOADS,
  name: process.env.VELORA_NAME ?? process.env.VIMALSHARE_NAME,
  chunkSize: process.env.CHUNK_BYTES,
  remoteUrl: process.env.PUBLIC_ORIGIN || "https://vimalshare.online",
  pickFolder,
});
console.log(
  "Velora is running. Open this private URL on the laptop:\n" +
    service.hostUrl +
    "\nPress Ctrl+C to quit.",
);
const browser = spawn(
  windows ? "rundll32.exe" : "xdg-open",
  windows
    ? ["url.dll,FileProtocolHandler", service.hostUrl]
    : [service.hostUrl],
  { stdio: "ignore", detached: true },
);
browser.on("error", () => {});
browser.unref();
for (const sig of ["SIGINT", "SIGTERM"])
  process.once(sig, async () => {
    await service.close();
    process.exit(0);
  });
