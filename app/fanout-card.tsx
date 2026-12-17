"use client";
import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Eye, FolderInput, Users, X } from "lucide-react";
import { describe, size, type Batch, type Transfer } from "../lib/client";
import { summarize, type Fanout } from "../lib/batches";
import { kindOf, type Kind } from "../lib/preview";
import { KindIcon } from "./file-kind";
import { Thumb } from "./transfer-group";

type Props = {
  entry: Fanout;
  me: string;
  // Device names by id, for the members list.
  names: Record<string, string>;
  hasSource: (t: Transfer) => boolean;
  local: (t: Transfer) => (() => Promise<Blob>) | undefined;
  preview: (t: Transfer) => (() => void) | undefined;
  cancelAll: () => Promise<void>;
  reselectAll: (files: File[]) => Promise<string>;
};
const THUMBS = 6;
// The upload's own words: the sender is not waiting to download anything.
const UPLOAD: Record<string, string> = {
  Transferring: "Uploading",
  "Ready to download": "Uploaded",
  Verified: "Delivered",
};

// Files this device sent to everyone in the group: one upload, and how far each device got.
export default function FanoutCard({
  entry,
  me,
  names,
  hasSource,
  local,
  preview,
  cancelAll,
  reselectAll,
}: Props) {
  const { carriers, deliveries } = entry;
  const listId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const files = entry.batch?.count ?? Math.max(carriers.length, 1);
  const batch: Batch = entry.batch ?? {
    id: entry.key,
    count: files,
    bytes: carriers.reduce((n, t) => n + t.size, 0),
  };
  const upload = summarize(carriers, me, batch);
  const uploading = carriers.some((t) => t.state === "active");
  const [speed, setSpeed] = useState(0);
  const sample = useRef({ done: upload.done, time: Date.now() });
  useEffect(() => {
    const time = Date.now(),
      ms = time - sample.current.time;
    if (!uploading || ms > 350) {
      setSpeed(uploading && ms > 0 ? Math.max(0, ((upload.done - sample.current.done) * 1000) / ms) : 0);
      sample.current = { time, done: upload.done };
    }
  }, [upload.done, uploading]);

  async function run(label: string, task: () => Promise<string | void>) {
    if (working) return;
    setWorking(label);
    setError("");
    setResult("");
    try {
      const message = await task();
      if (message) setResult(message);
    } catch (e) {
      setError(describe(e));
    } finally {
      setWorking("");
    }
  }

  const kinds = new Set(carriers.map((t) => kindOf(t.name, t.type)));
  const kind: Kind = kinds.size === 1 ? [...kinds][0] : "none";
  const noun =
    files === 1 ? "file" : kind === "image" ? "photos" : kind === "video" ? "videos" : "files";
  const members = [...new Set(deliveries.map((d) => d.recipient))];
  // Devices are named by their kind ("Android phone"): number the ones that share a name.
  const label: Record<string, string> = {};
  const seen: Record<string, number> = {};
  for (const id of members) {
    const name = names[id] || "Device";
    const n = (seen[name] = (seen[name] || 0) + 1);
    label[id] = n > 1 ? name + " (" + n + ")" : name;
  }
  const status = UPLOAD[upload.status] ?? upload.status;
  const thumbs = carriers
    .filter((t) => t.thumb || (kindOf(t.name, t.type) === "image" && local(t)))
    .slice(0, THUMBS);
  const missing = carriers.filter(
    (t) => ["offered", "active", "paused"].includes(t.state) && !hasSource(t),
  );
  const live = carriers.some((t) => ["offered", "active", "paused", "ready"].includes(t.state));

  return (
    <article className="history-row group-card fanout-card" aria-label={files + " " + noun + " to everyone"}>
      <div className="row transfer-head" style={{ justifyContent: "space-between" }}>
        <div className="row transfer-info">
          <span className="row-kind">
            <KindIcon kind={kind} />
            {files > 1 && <span className="group-count" aria-hidden="true">{files}</span>}
            <span className="row-direction out" aria-label="Outgoing">
              <ArrowUpRight />
            </span>
          </span>
          <div className="transfer-text">
            <strong>
              {files === 1 && carriers[0] ? carriers[0].name : files + " " + noun}
            </strong>
            <p className="muted">
              {size(batch.bytes)} · <Users className="inline-icon" aria-hidden="true" /> To everyone
              ({members.length} {members.length === 1 ? "device" : "devices"})
            </p>
          </div>
        </div>
        <span role="status" className={"pill " + (status === "Delivered" ? "good" : upload.tone)}>
          {status === "Delivered" && <Check />}
          {working || status}
        </span>
      </div>

      {thumbs.length > 0 && (
        <div className="group-strip">
          {thumbs.map((t) => (
            <Thumb key={t.id} id={t.id} load={local(t)} src={t.thumb} name={t.name} open={preview(t)} />
          ))}
          {files > thumbs.length && <span className="group-more">+{files - thumbs.length}</span>}
        </div>
      )}

      {(uploading || carriers.some((t) => t.state === "paused")) && (
        <>
          <progress aria-label="Upload progress" max={upload.total || 1} value={upload.done} />
          <small className="group-progress">
            Uploading once for everyone · {size(upload.done)} of {size(upload.total)}
            {speed > 0 && uploading ? " · " + (speed / 1e6).toFixed(1) + " MB/s" : ""}
          </small>
        </>
      )}

      <ul className="fanout-members" aria-label="Devices">
        {members.map((id) => {
          const own = deliveries.filter((d) => d.recipient === id);
          const s = summarize(own, me, batch);
          const moving = own.some((d) => d.state === "active");
          const percent = s.total ? Math.floor((s.done * 100) / s.total) : 0;
          return (
            <li key={id}>
              <span className="member-name">{label[id]}</span>
              <span className={"member-status " + (s.tone || (s.status === "Cancelled" ? "off" : ""))}>
                {s.tone === "good" && <Check />}
                {moving ? percent + "%" : s.status}
              </span>
              {moving && (
                <progress
                  className="member-bar"
                  aria-label={label[id] + " progress"}
                  max={s.total || 1}
                  value={s.done}
                />
              )}
            </li>
          );
        })}
      </ul>

      {result && <small role="status" className="group-result">{result}</small>}
      {error && <p className="alert" role="alert">{error}</p>}

      <div className="row actions">
        {missing.length > 0 && (
          <button className="secondary" disabled={!!working} onClick={() => picker.current?.click()}>
            <FolderInput />
            Select original files
          </button>
        )}
        {live && (
          <button className="ghost" disabled={!!working} onClick={() => void run("Cancelling…", cancelAll)}>
            <X />
            Cancel all
          </button>
        )}
        <button
          className="ghost group-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown />
          {open ? "Hide files" : "Show files (" + carriers.length + ")"}
        </button>
      </div>
      {open && (
        <ul className="fanout-files" id={listId}>
          {carriers.map((t) => {
            const show = preview(t);
            return (
              <li key={t.id}>
                <KindIcon kind={kindOf(t.name, t.type)} />
                <span className="fanout-file-text">
                  <strong>{t.name}</strong>
                  <small>{size(t.size)}</small>
                </span>
                {show && (
                  <button className="secondary" onClick={show} aria-label={"Preview " + t.name}>
                    <Eye />
                    Preview
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Select original files"
        onChange={(e) => {
          const chosen = Array.from(e.target.files || []);
          e.target.value = "";
          if (chosen.length) void run("Checking files…", () => reselectAll(chosen));
        }}
      />
    </article>
  );
}
