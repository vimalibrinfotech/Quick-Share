"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  Download,
  FileArchive,
  FolderInput,
  ShieldCheck,
  X,
} from "lucide-react";
import { describe, size, type Batch, type Transfer } from "../lib/client";
import { summarize } from "../lib/batches";
import { kindOf, type Kind } from "../lib/preview";
import { KindIcon } from "./file-kind";

type Progress = (n: number) => void;
type Props = {
  batch: Batch;
  items: Transfer[];
  me: string;
  // This device sent the files and still has the original (it can keep sending).
  hasSource: (t: Transfer) => boolean;
  // The file's bytes, when they are on this device already (no network needed).
  local: (t: Transfer) => (() => Promise<Blob>) | undefined;
  preview: (t: Transfer) => (() => void) | undefined;
  row: (t: Transfer) => ReactNode;
  acceptAll: () => Promise<void>;
  cancelAll: () => Promise<void>;
  // Received files: save them together, as a ZIP, or check the copies a phone saved.
  saveAll?: (items: Transfer[], progress: Progress) => Promise<void>;
  zip?: (items: Transfer[], progress: Progress) => Promise<void>;
  verifyAll?: (files: File[], progress: Progress) => Promise<string>;
  reselectAll: (files: File[]) => Promise<string>;
  // Shown under a request before it is accepted.
  acceptHint?: string;
};
const THUMBS = 6;
const ZIP_LIMIT = 2 ** 32 - 64 * 1024 * 1024;

// A file's photo: from its bytes when they are on this device, otherwise the small picture
// that came with the request. The bytes are loaded once per file: the parent re-renders many
// times a second while files move.
export function Thumb({
  id,
  load,
  src,
  name,
  open,
}: {
  id: string;
  load?: () => Promise<Blob>;
  src?: string;
  name: string;
  open?: () => void;
}) {
  const [url, setUrl] = useState("");
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    if (!loader.current) return;
    let alive = true,
      made = "";
    loader
      .current()
      .then((blob) => {
        if (!alive || blob.size > 30 * 1024 * 1024) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => {});
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [id, !!load]);
  const shown = url || src;
  const picture = shown ? <img src={shown} alt="" /> : <KindIcon kind="image" />;
  // Before the file is on this device there is nothing to open: a picture, not a button.
  if (!open)
    return (
      <span className="group-thumb" role="img" aria-label={name} title={name}>
        {picture}
      </span>
    );
  return (
    <button type="button" className="group-thumb" onClick={open} aria-label={"Preview " + name} title={name}>
      {picture}
    </button>
  );
}

export default function TransferGroup({
  batch,
  items,
  me,
  hasSource,
  local,
  preview,
  row,
  acceptAll,
  cancelAll,
  saveAll,
  zip,
  verifyAll,
  reselectAll,
  acceptHint,
}: Props) {
  const s = summarize(items, me, batch);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [speed, setSpeed] = useState(0);
  const sample = useRef({ done: s.done, time: Date.now() });
  const verifyPicker = useRef<HTMLInputElement>(null),
    sourcePicker = useRef<HTMLInputElement>(null);
  const moving = items.some((t) => t.state === "active");
  useEffect(() => {
    const time = Date.now(),
      ms = time - sample.current.time;
    if (!moving || ms > 350) {
      setSpeed(moving && ms > 0 ? Math.max(0, ((s.done - sample.current.done) * 1000) / ms) : 0);
      sample.current = { time, done: s.done };
    }
  }, [s.done, moving]);

  async function run(label: string, task: () => Promise<string | void>) {
    if (working) return;
    setWorking(label);
    setError("");
    setResult("");
    try {
      const message = await task();
      if (message) setResult(message);
    } catch (e) {
      // Closing a folder or file picker is not an error.
      if ((e as DOMException)?.name !== "AbortError") setError(describe(e));
    } finally {
      setWorking("");
    }
  }

  const kinds = new Set(items.map((t) => kindOf(t.name, t.type)));
  const kind: Kind = kinds.size === 1 ? [...kinds][0] : "none";
  const noun = kind === "image" ? "photos" : kind === "video" ? "videos" : "files";
  const verb = s.incoming ? "Receiving" : "Sending";
  const finishedWord = s.incoming ? "Received" : "Sent";
  const done = s.live === 0 && s.arrived >= s.expected;
  const thumbs = items
    .filter((t) => t.thumb || (kindOf(t.name, t.type) === "image" && local(t)))
    .slice(0, THUMBS);
  const names = items.slice(0, 3).map((t) => t.name);
  const missing = items.filter(
    (t) => !s.incoming && ["offered", "active", "paused"].includes(t.state) && !hasSource(t),
  );
  const received = items.filter((t) => t.state === "verified");
  const waiting = items.filter((t) => t.state === "ready");
  const saving = s.incoming && s.live === 0;
  const toSave = saveAll && saving ? (waiting.length ? waiting : received) : [];
  const zipBytes = received.reduce((n, t) => n + t.size, 0);
  const pending = s.offered + Math.max(0, s.expected - s.arrived);
  const filesDone = s.verified + s.ready;

  return (
    <article className="history-row group-card" aria-label={s.expected + " " + noun}>
      <div className="row transfer-head" style={{ justifyContent: "space-between" }}>
        <div className="row transfer-info">
          <span className="row-kind">
            <KindIcon kind={kind} />
            <span className="group-count" aria-hidden="true">{s.expected}</span>
            <span className={"row-direction " + (s.incoming ? "in" : "out")} aria-label={s.incoming ? "Incoming" : "Outgoing"}>
              {s.incoming ? <ArrowDownLeft /> : <ArrowUpRight />}
            </span>
          </span>
          <div className="transfer-text">
            <strong>
              {s.expected} {noun}
            </strong>
            <p className="muted">
              {size(batch.bytes)} · {done && s.verified ? finishedWord : verb}
            </p>
          </div>
        </div>
        <span role="status" className={"pill " + s.tone}>
          {s.tone === "good" && <Check />}
          {working || s.status}
        </span>
      </div>

      {thumbs.length ? (
        <div className="group-strip">
          {thumbs.map((t) => (
            <Thumb key={t.id} id={t.id} load={local(t)} src={t.thumb} name={t.name} open={preview(t)} />
          ))}
          {s.expected > thumbs.length && (
            <span className="group-more">+{s.expected - thumbs.length}</span>
          )}
        </div>
      ) : (
        <p className="group-names muted">
          {names.join(" · ")}
          {s.expected > names.length && <> · +{s.expected - names.length} more</>}
        </p>
      )}

      {(moving || items.some((t) => t.state === "paused")) && (
        <>
          <progress aria-label="Batch progress" max={s.total || 1} value={s.done} />
          <small className="group-progress">
            {filesDone} of {s.expected} {noun} · {size(s.done)} of {size(s.total)}
            {speed > 0 && moving
              ? " · " + (speed / 1e6).toFixed(1) + " MB/s · " + Math.ceil((s.total - s.done) / speed) + "s remaining"
              : ""}
          </small>
        </>
      )}
      {s.incoming && s.offered > 0 && acceptHint && <small className="muted">{acceptHint}</small>}
      {s.note && <small className="muted">{s.note}</small>}
      {result && <small role="status" className="group-result">{result}</small>}
      {error && <p className="alert" role="alert">{error}</p>}

      <div className="row actions">
        {s.incoming && s.offered > 0 && (
          <button className="primary" disabled={!!working} onClick={() => void run("Accepting…", acceptAll)}>
            <Check />
            Accept all ({pending})
          </button>
        )}
        {s.live > 0 && (
          <button className="ghost" disabled={!!working} onClick={() => void run(s.incoming && s.live === s.offered ? "Declining…" : "Cancelling…", cancelAll)}>
            <X />
            {s.incoming && s.live === s.offered ? "Decline all" : "Cancel all"}
          </button>
        )}
        {missing.length > 0 && (
          <button className="secondary" disabled={!!working} onClick={() => sourcePicker.current?.click()}>
            <FolderInput />
            Select original files
          </button>
        )}
        {toSave.length > 0 && (
          <button
            className="primary"
            disabled={!!working}
            onClick={() =>
              void run("Saving…", () =>
                saveAll!(toSave, (n) => setWorking("Saving " + n + " of " + toSave.length + "…")),
              )
            }
          >
            <Download />
            Save all ({toSave.length})
          </button>
        )}
        {zip && saving && received.length > 1 && zipBytes < ZIP_LIMIT && (
          <button
            className="secondary"
            disabled={!!working}
            onClick={() =>
              void run("Making ZIP…", () =>
                zip(received, (bytes) =>
                  setWorking("Making ZIP " + Math.floor((bytes * 100) / (zipBytes || 1)) + "%…"),
                ),
              )
            }
          >
            <FileArchive />
            Download ZIP
          </button>
        )}
        {verifyAll && waiting.length > 0 && s.live === 0 && (
          <button className="secondary" disabled={!!working} onClick={() => verifyPicker.current?.click()}>
            <ShieldCheck />
            Verify saved files
          </button>
        )}
        <button
          className="ghost group-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown />
          {open ? "Hide files" : "Show files (" + items.length + ")"}
        </button>
      </div>
      {open && (
        <div className="group-files" id={listId}>
          {items.map((t) => (
            <div key={t.id}>{row(t)}</div>
          ))}
        </div>
      )}
      <input
        ref={verifyPicker}
        type="file"
        multiple
        hidden
        aria-label="Select saved files to verify"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = "";
          if (files.length && verifyAll)
            void run("Verifying…", () =>
              verifyAll(files, (n) => setWorking("Verifying " + n + " of " + files.length + "…")),
            );
        }}
      />
      <input
        ref={sourcePicker}
        type="file"
        multiple
        hidden
        aria-label="Select original files"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = "";
          if (files.length) void run("Checking files…", () => reselectAll(files));
        }}
      />
    </article>
  );
}
