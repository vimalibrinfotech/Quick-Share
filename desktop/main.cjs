const { app, dialog, Menu, Tray, nativeImage, shell } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
let service, tray;
const base = app.getAppPath();
// The app opens no windows: it is a tray icon plus a local server, and the UI runs in the
// user's own browser. On Linux, where AppArmor can block the user namespaces Chromium's
// sandbox needs (Ubuntu 24.04), Chromium would abort at start-up. The AppImage's launcher
// passes --no-sandbox on the command line (scripts/package-desktop.mjs), which is the only
// place Chromium reads it in time; the switch here covers the GPU and network helpers when the
// app is started some other way.
if (process.platform === "linux") {
  app.commandLine.appendSwitch("no-sandbox");
  app.disableHardwareAcceleration();
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (service) void shell.openExternal(service.hostUrl);
  });
  app.on("window-all-closed", () => {});
  app
    .whenReady()
    .then(async () => {
      const { startLocal } = await import(
        pathToFileURL(path.join(base, "server/local.mjs")).href
      );
      service = await startLocal({
        webRoot: path.join(base, "out"),
        port: Number(process.env.PORT || 4242),
        data: process.env.VELORA_DATA ?? process.env.VIMALSHARE_DATA,
        destination: process.env.VELORA_DOWNLOADS ?? process.env.VIMALSHARE_DOWNLOADS,
        name: process.env.VELORA_NAME ?? process.env.VIMALSHARE_NAME,
        chunkSize: process.env.CHUNK_BYTES,
        remoteUrl: process.env.PUBLIC_ORIGIN || "https://vimalshare.online",
        pickFolder: async () => {
          const result = await dialog.showOpenDialog({
            properties: ["openDirectory", "createDirectory"],
          });
          return result.canceled ? null : result.filePaths[0];
        },
      });
      tray = new Tray(
        nativeImage
          .createFromPath(path.join(base, "icon.png"))
          .resize({ width: 24, height: 24 }),
      );
      tray.setToolTip("Velora");
      tray.setContextMenu(
        Menu.buildFromTemplate([
          {
            label: "Open Velora",
            click: () => shell.openExternal(service.hostUrl),
          },
          { label: "Quit", role: "quit" },
        ]),
      );
      tray.on("click", () => shell.openExternal(service.hostUrl));
      await shell.openExternal(service.hostUrl);
    })
    .catch((e) => {
      dialog.showErrorBox("Velora could not start", e.message);
      app.quit();
    });
  app.on("will-quit", () => {
    void service?.close();
  });
}
