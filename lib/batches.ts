// Files chosen and sent together travel as a batch: the receiver accepts, follows and saves
// them as one request instead of file by file.
import type { Batch, Transfer } from "./client";

export const MAX_BATCH = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The batch an offer claims, reduced to its known fields, or null when it is malformed.
export function validBatch(b: unknown): Batch | null {
  if (!b || typeof b !== "object") return null;
  const { id, count, bytes } = b as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    !Number.isSafeInteger(count) ||
    (count as number) < 2 ||
    (count as number) > MAX_BATCH ||
    !Number.isSafeInteger(bytes) ||
    (bytes as number) < 0
  )
    return null;
  return { id, count: count as number, bytes: bytes as number };
}

export type Fanout = {
  kind: "fanout";
  key: string;
  batch?: Batch;
  // The uploads (one per file) and every device's delivery of them.
  carriers: Transfer[];
  deliveries: Transfer[];
};
export type Entry =
  | { kind: "one"; t: Transfer }
  | { kind: "batch"; key: string; batch: Batch; items: Transfer[] }
  | Fanout;

// The transfer list as single files, batches, and files this device sent to everyone. A group
// takes the place of its newest file and lists its files in the order they were sent.
export function groupTransfers(list: Transfer[], me = ""): Entry[] {
  const out: Entry[] = [];
  const groups = new Map<string, Extract<Entry, { kind: "batch" }>>();
  const fans = new Map<string, Fanout>();
  for (const t of list) {
    const carrier = t.recipient === "*";
    if (carrier || (t.via && t.sender === me)) {
      const key = "fan:" + (t.batch?.id ?? (carrier ? t.id : t.via));
      let f = fans.get(key);
      if (!f) {
        f = { kind: "fanout", key, batch: t.batch, carriers: [], deliveries: [] };
        fans.set(key, f);
        out.push(f);
      }
      (carrier ? f.carriers : f.deliveries).push(t);
      continue;
    }
    if (!t.batch) {
      out.push({ kind: "one", t });
      continue;
    }
    const key = t.sender + ":" + t.batch.id;
    let g = groups.get(key);
    if (!g) {
      g = { kind: "batch", key, batch: t.batch, items: [] };
      groups.set(key, g);
      out.push(g);
    }
    g.items.push(t);
  }
  for (const g of groups.values()) g.items.sort((a, b) => a.created - b.created);
  for (const f of fans.values()) f.carriers.sort((a, b) => a.created - b.created);
  return out;
}

const FINAL = ["verified", "failed", "cancelled"];

export type Summary = {
  incoming: boolean;
  // Files the sender chose, and how many of their offers have arrived.
  expected: number;
  arrived: number;
  offered: number;
  live: number;
  ready: number;
  verified: number;
  failed: number;
  cancelled: number;
  // Bytes still part of the batch (cancelled and failed files drop out) and bytes moved.
  total: number;
  done: number;
  status: string;
  tone: "" | "warn" | "good";
  note: string;
};

export function summarize(items: Transfer[], me: string, batch: Batch): Summary {
  const incoming = items[0]?.recipient === me;
  const count = (state: string) => items.filter((t) => t.state === state).length;
  const offered = count("offered"),
    active = count("active"),
    paused = count("paused"),
    ready = count("ready"),
    verified = count("verified"),
    failed = count("failed"),
    cancelled = count("cancelled");
  const arrived = items.length,
    expected = Math.max(batch.count, arrived),
    arrivedBytes = items.reduce((n, t) => n + t.size, 0);
  let total = Math.max(0, batch.bytes - arrivedBytes),
    done = 0;
  for (const t of items) {
    if (t.state === "failed" || t.state === "cancelled") continue;
    total += t.size;
    done += t.state === "verified" || t.state === "ready" ? t.size : t.offset;
  }
  let status: string,
    tone: Summary["tone"] = "";
  if (active) status = "Transferring";
  else if (paused) status = "Paused";
  else if (offered) {
    status = incoming ? "Approval needed" : "Awaiting approval";
    tone = "warn";
  } else if (arrived < expected && !items.every((t) => t.state === "cancelled"))
    status = incoming ? "Waiting for sender" : "Sending requests";
  else if (ready) status = "Ready to download";
  else if (verified) {
    status = "Verified";
    tone = "good";
  } else status = failed ? "Failed" : "Cancelled";
  const note = [
    verified && (failed || cancelled) ? verified + " verified" : "",
    failed ? failed + " failed" : "",
    cancelled && (verified || failed || active || paused || offered || ready)
      ? cancelled + " cancelled"
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    incoming,
    expected,
    arrived,
    offered,
    live: offered + active + paused,
    ready,
    verified,
    failed,
    cancelled,
    total,
    done,
    status,
    tone,
    note,
  };
}

export const finished = (t: Transfer) => FINAL.includes(t.state);

// A file name not yet in `taken` (compared without case, as Windows and macOS do), adding
// " (1)", " (2)"… before the extension.
export function uniqueName(name: string, taken: Set<string>) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name,
    ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 0; ; n++) {
    const candidate = n ? stem + " (" + n + ")" + ext : name;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}
