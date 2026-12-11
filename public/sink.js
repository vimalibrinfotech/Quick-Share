// One worker owns one accepted file. Flush each acknowledged block before reporting its offset.
let handle;
self.onmessage = async ({ data }) => {
  try {
    if (data.op === "open") {
      if (!/^[a-f0-9-]{36}$/.test(data.id)) throw Error("Invalid transfer ID.");
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle("vimalshare-" + data.id, {
        create: true,
      });
      handle = await file.createSyncAccessHandle();
      self.postMessage({ offset: handle.getSize() });
      return;
    }
    if (data.op === "write") {
      if (handle.getSize() !== data.offset)
        throw Error("Saved offset changed.");
      const n = handle.write(data.bytes, { at: data.offset });
      if (n !== data.bytes.byteLength) {
        handle.truncate(data.offset);
        throw Error("Incomplete disk write.");
      }
      handle.flush();
      self.postMessage({ offset: handle.getSize() });
      return;
    }
    handle?.close();
    handle = null;
    self.postMessage({ offset: 0 });
  } catch (e) {
    self.postMessage({
      error: e.message || "Unable to write to device storage.",
    });
  }
};
