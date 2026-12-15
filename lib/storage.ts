// IndexedDB holds only cleanup metadata. Incoming file bytes live in OPFS.
let dbPromise: Promise<IDBDatabase> | undefined;
function db() {
  if (!dbPromise)
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("velora-storage", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("temporary", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  return dbPromise;
}
async function mutate(fn: (s: IDBObjectStore) => void) {
  const database = await db();
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction("temporary", "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    fn(tx.objectStore("temporary"));
  });
}
export function trackTemp(id: string) {
  return mutate((s) => s.put({ id, touched: Date.now() }));
}
export async function removeTemp(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry("velora-" + id);
  } catch (e) {
    if ((e as DOMException).name !== "NotFoundError") throw e;
  }
  await mutate((s) => s.delete(id));
}
// The app was called VimalShare: move its saved browser settings to the new key names once.
export function migrateKeys() {
  for (const store of [localStorage, sessionStorage])
    for (const key of Object.keys(store))
      if (key.startsWith("vimalshare-")) {
        const renamed = "velora-" + key.slice("vimalshare-".length);
        if (store.getItem(renamed) === null)
          store.setItem(renamed, store.getItem(key)!);
        store.removeItem(key);
      }
}
// Partial files saved under the old name are no longer tracked: delete those older than a day,
// then the old cleanup database once none are left.
async function expireOldTemps(root: FileSystemDirectoryHandle) {
  let left = 0;
  const entries = (root as unknown as {
    entries(): AsyncIterable<[string, FileSystemHandle]>;
  }).entries();
  for await (const [name, handle] of entries) {
    if (!name.startsWith("vimalshare-") || handle.kind !== "file") continue;
    const file = await (handle as FileSystemFileHandle).getFile();
    if (file.lastModified < Date.now() - 86400000)
      await root.removeEntry(name).catch(() => left++);
    else left++;
  }
  if (!left) indexedDB.deleteDatabase("vimalshare-storage");
}
export async function expireTemps() {
  if (!navigator.storage?.getDirectory) return;
  await expireOldTemps(await navigator.storage.getDirectory()).catch(() => {});
  const database = await db();
  const rows = await new Promise<{ id: string; touched: number }[]>(
    (resolve, reject) => {
      const req = database
        .transaction("temporary")
        .objectStore("temporary")
        .getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    },
  );
  for (const row of rows)
    if (row.touched < Date.now() - 86400000)
      await removeTemp(row.id).catch(() => {});
}
