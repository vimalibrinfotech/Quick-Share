export type Transfer = {
  id: string;
  name: string;
  type: string;
  size: number;
  sender: string;
  recipient: string;
  state: string;
  offset: number;
  created: number;
  updated: number;
  startedAt?: number;
  completedAt?: number;
  sha256: string | null;
  expected: string | null;
  revision?: number;
  savedName?: string;
  // Files chosen and sent together: the receiver decides on them as one request.
  batch?: Batch;
  // Nearby "send to everyone": the one upload (the carrier) has recipient "*", and each device's
  // copy of it names that carrier here.
  via?: string;
  // A tiny picture of a photo, shown on the request before it is accepted. It is a small
  // JPEG, PNG or WebP data URL, kept in memory only and never saved with the transfer.
  thumb?: string;
};
export const EVERYONE = "*";
export type Batch = { id: string; count: number; bytes: number };
// A random v4 UUID. crypto.randomUUID only exists on HTTPS pages, and Nearby pages are plain
// HTTP on the local network.
export function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}
export type Device = { id: string; name: string; online: boolean };
export type Snapshot = {
  device: string;
  devices: Device[];
  transfers: Transfer[];
  adapters?: { address: string; label: string }[];
  address?: string;
  destination?: string;
  canPick?: boolean;
};
export type Config = {
  mode: "nearby" | "remote";
  /** Set to "phone" when the Android app hosts Nearby; the screen then says phone, not laptop. */
  hostKind?: "phone";
  remoteUrl?: string;
  chunkSize: number;
  maxChunkSize?: number;
  maxSize: number;
};
export type Invite = {
  url: string;
  qr: string;
  expires: number;
  code?: string;
  codeExpires?: number;
};
export type JoinRequest = { id: string; name: string };
export async function request<T>(
  path: string,
  token = "",
  body?: unknown,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const r = await fetch(path, {
    cache: "no-store",
    ...options,
    method: options.method || (body !== undefined ? "POST" : "GET"),
    headers,
    body: body === undefined ? options.body : JSON.stringify(body),
  });
  const result = await r.json();
  if (!r.ok)
    throw Object.assign(new Error(result.error || "Request failed."), {
      status: r.status,
    });
  return result;
}
type ChecksumOptions = {
  signal?: AbortSignal;
  onProgress?: (bytesRead: number) => void;
};
export function checksum(
  file: File,
  { signal, onProgress }: ChecksumOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const w = new Worker("/digest.js", { type: "module" });
    function stop() {
      signal?.removeEventListener("abort", abort);
      w.terminate();
    }
    function abort() {
      stop();
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
    w.onmessage = ({ data }) => {
      if (typeof data.bytesRead === "number") {
        onProgress?.(data.bytesRead);
        return;
      }
      stop();
      data.error ? reject(Error(data.error)) : resolve(data.digest);
    };
    w.onerror = () => {
      stop();
      reject(Error("Unable to verify file."));
    };
    try {
      w.postMessage(onProgress ? { file } : file);
    } catch (error) {
      stop();
      reject(error);
    }
  });
}
export function size(n: number) {
  if (n < 1000) return n + " B";
  const labels = ["KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n / 1000;
  while (v >= 1000 && i < labels.length - 1) {
    v /= 1000;
    i++;
  }
  return (
    new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(v) +
    " " +
    labels[i]
  );
}
export const describe = (e: unknown) =>
  e instanceof Error ? e.message : String(e);
export function deviceName() {
  const ua = navigator.userAgent;
  return /Android/i.test(ua)
    ? "Android phone"
    : /iPhone|iPad/i.test(ua)
      ? "iOS device"
      : /Windows/i.test(ua)
        ? "Windows laptop"
        : /Mac/i.test(ua)
          ? "Mac"
          : /CrOS/i.test(ua)
            ? "Chromebook"
            : /Linux/i.test(ua)
              ? "Linux laptop"
              : "Browser device";
}
// Desktop app downloads. scripts/package-desktop.mjs gives each release asset a fixed
// name, so these "latest" links always serve the newest GitHub Release.
export const RELEASES = "https://github.com/vimalibrinfotech/Quick-Share/releases";
export const DOWNLOAD_WINDOWS =
  RELEASES + "/latest/download/Velora-Setup-x64.exe";
export const DOWNLOAD_LINUX =
  RELEASES + "/latest/download/Velora-x86_64.AppImage";
