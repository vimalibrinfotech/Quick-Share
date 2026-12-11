// IndexedDB holds only cleanup metadata. Incoming file bytes live in OPFS.
let dbPromise: Promise<IDBDatabase> | undefined;
function db() {
  if (!dbPromise)
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("vimalshare-storage", 1);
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
    await root.removeEntry("vimalshare-" + id);
  } catch (e) {
    if ((e as DOMException).name !== "NotFoundError") throw e;
  }
  await mutate((s) => s.delete(id));
}
export async function expireTemps() {
  if (!navigator.storage?.getDirectory) return;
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
