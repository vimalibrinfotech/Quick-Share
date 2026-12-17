"use client";
import { useEffect, useRef, useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Download,
  Eye,
  Pause,
  Play,
  X,
} from "lucide-react";
import { describe, size, type Transfer } from "../lib/client";
import { kindOf } from "../lib/preview";
import { KindIcon } from "./file-kind";
export type Verification =
  | { bytes: number; error?: never }
  | { error: string; bytes?: never };
type Props = {
  t: Transfer;
  me: string;
  source: boolean;
  remote: boolean;
  connected: boolean;
  verification?: Verification;
  action: (op: string) => Promise<void>;
  choose: (f: File) => Promise<void>;
  save: () => void;
  // Opens the file in the preview viewer, when this device can see its bytes.
  preview?: () => void;
};
const completionDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

function elapsed(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 1) return "less than 1 sec";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const parts = [];
  if (hours) parts.push(hours + " hr");
  if (minutes) parts.push(minutes + " min");
  if (seconds % 60) parts.push(seconds % 60 + " sec");
  return parts.join(" ");
}

export default function TransferRow({
  t,
  me,
  source,
  remote,
  connected,
  verification,
  action,
  choose,
  save,
  preview,
}: Props) {
  const incoming = t.recipient === me,
    picker = useRef<HTMLInputElement>(null);
  const sample = useRef({ offset: t.offset, time: Date.now() });
  const [speed, setSpeed] = useState(0);
  const [stalled, setStalled] = useState(false);
  const [pending, setPending] = useState("");
  const [controlError, setControlError] = useState("");
  useEffect(() => {
    setStalled(false);
    if (remote || t.state !== "active" || t.offset === t.size) return;
    const timer = setTimeout(() => setStalled(true), 15_000);
    return () => clearTimeout(timer);
  }, [remote, t.id, t.state, t.offset, t.size]);
  async function control(label: string, operation: () => Promise<void>) {
    if (pending) return;
    setPending(label);
    setControlError("");
    try {
      await operation();
    } catch (e) {
      setControlError(e instanceof TypeError || (e as Error)?.name === "TimeoutError"
        ? "Could not reach the host. Reconnect to the same Wi-Fi and try again."
        : describe(e));
    } finally {
      setPending("");
    }
  }
  useEffect(() => {
    const time = Date.now(),
      ms = time - sample.current.time;
    if (t.state !== "active" || ms > 350) {
      setSpeed(
        t.state === "active" && ms > 0
          ? Math.max(0, ((t.offset - sample.current.offset) * 1000) / ms)
          : 0,
      );
      sample.current = { time, offset: t.offset };
    }
  }, [t.offset, t.state]);
  const labels: Record<string, string> = {
    offered: incoming ? "Approval needed" : "Awaiting approval",
    active: "Transferring",
    paused: "Paused",
    ready: "Ready to download",
    verified: "Verified",
    failed: "Verification failed",
    cancelled: "Cancelled",
  };
  const active = ["active", "paused"].includes(t.state);
  const needsSource = !incoming && !source && active;
  const waiting = !remote && t.state === "active" && (stalled || !connected);
  const verifying = t.state === "active" && t.offset === t.size;
  let status = verifying ? "Verifying file" : labels[t.state];
  if (waiting) status = !connected ? "Waiting to reconnect" : incoming ? "Waiting for sender" : "Waiting for host";
  if (needsSource) status = "Select original file";
  const verified = t.state === "verified";
  const ready = t.state === "ready";
  const savedCopy = incoming && !remote && ready;
  const checked = savedCopy ? verification?.bytes : undefined;
  const verificationError = savedCopy ? verification?.error : undefined;
  const finishedAt = verified
    ? t.completedAt ?? (remote ? undefined : t.updated)
    : ready ? t.updated : undefined;
  const start = t.startedAt ?? (remote ? undefined : t.created);
  const duration = start !== undefined && finishedAt !== undefined && finishedAt >= start
    ? elapsed(finishedAt - start)
    : undefined;
  const finishLabel = ready ? "Ready" : "Verified";
  let recoveryHint = "";
  if (active && !remote) {
    if (needsSource) recoveryHint = "Choose the same file on this device to continue from the saved position.";
    else if (waiting && incoming) recoveryHint = "Reopen Velora on the sending device and reconnect it to the same network.";
    else if (!incoming && me !== "host") recoveryHint = "Keep Velora open while sending. If Android suspends this tab, reopen it to continue.";
  }
  return (
    <article className="history-row stack">
      <div className="row transfer-head" style={{ justifyContent: "space-between" }}>
        <div className="row transfer-info">
          <span className="row-kind">
            {t.thumb ? (
              <img className="row-thumb" src={t.thumb} alt="" />
            ) : (
              <KindIcon kind={kindOf(t.name, t.type)} />
            )}
            <span className={"row-direction " + (incoming ? "in" : "out")} aria-label={incoming ? "Incoming" : "Outgoing"}>
              {incoming ? <ArrowDownLeft /> : <ArrowUpRight />}
            </span>
          </span>
          <div className="transfer-text">
            <strong style={{ overflowWrap: "anywhere" }}>{t.name}</strong>
            <p className="muted">
              {size(t.size)} · {verified
                ? (incoming ? "Received" : "Sent")
                : (incoming ? "Receiving" : "Sending")}
            </p>
            {finishedAt !== undefined && (
              <small className="transfer-timing">
                <span>
                  {finishLabel}{" "}
                  <time dateTime={new Date(finishedAt).toISOString()}>
                    {completionDate.format(finishedAt)}
                  </time>
                </span>
                {duration && (
                  <span>
                    {t.startedAt === undefined ? "Offer" : "Accepted"} to {finishLabel.toLowerCase()} · {duration}
                  </span>
                )}
              </small>
            )}
          </div>
        </div>
        <span
          role="status"
          className={
            "pill " +
            (t.state === "verified"
              ? "good"
              : t.state === "offered"
                ? "warn"
                : "")
          }
        >
          {t.state === "verified" && <Check />}
          {pending || (checked !== undefined ? "Verifying saved file" : status)}
        </span>
      </div>
      {incoming &&
        !remote &&
        t.recipient !== "host" &&
        t.state === "offered" && (
          <small className="muted">
            Accepting temporarily stores a copy on the group laptop until
            verification, cancellation or expiry.
          </small>
        )}
      {active && (
        <>
          <progress
            aria-label="Transfer progress"
            max={t.size || 1}
            value={t.offset}
            style={{ width: "100%", accentColor: "var(--accent)" }}
          />
          <small>
            {size(t.offset)} of {size(t.size)}
            {speed > 0 && t.state === "active" && !verifying && !waiting && !needsSource
              ? " · " +
                (speed / 1e6).toFixed(1) +
                " MB/s · " +
                Math.ceil((t.size - t.offset) / speed) +
                "s remaining"
              : ""}
          </small>
        </>
      )}
      {recoveryHint && <small className="muted">{recoveryHint}</small>}
      {checked !== undefined && (
        <div className="verification-progress">
          <progress
            aria-label="Saved file verification progress"
            max={t.size || 1}
            value={t.size ? checked : 1}
          />
          <small>
            {checked === t.size
              ? "100% · Comparing checksum…"
              : `${Math.floor(checked * 100 / t.size)}% · ${size(checked)} of ${size(t.size)} checked`}
          </small>
        </div>
      )}
      {verificationError && (
        <p className="alert" role="alert">{verificationError}</p>
      )}
      {controlError && <p className="alert" role="alert">{controlError}</p>}
      <div className="row actions">
        {incoming && t.state === "offered" && (
          <button className="primary" disabled={!!pending} onClick={() => void control("Accepting…", () => action("accept"))}>
            <Check />
            Accept
          </button>
        )}
        {/* A file sent to everyone keeps going for the other devices: no pause for one. */}
        {active && !t.via && (
          <button
            className="secondary"
            disabled={!!pending}
            onClick={() => void control(t.state === "active" ? "Pausing…" : "Resuming…", () => action(t.state === "active" ? "pause" : "resume"))}
          >
            {t.state === "active" ? <Pause /> : <Play />}
            {t.state === "active" ? "Pause" : "Resume"}
          </button>
        )}
        {!source &&
          !incoming &&
          ["active", "paused", "offered"].includes(t.state) && (
            <button
              className="secondary"
              disabled={!!pending}
              onClick={() => picker.current?.click()}
            >
              Select original file
            </button>
          )}
        {checked === undefined && ["offered", "active", "paused", "ready"].includes(t.state) && (
          <button className="ghost" disabled={!!pending} onClick={() => void control("Cancelling…", () => action("cancel"))}>
            <X />
            {incoming && t.state === "offered" ? "Decline" : "Cancel"}
          </button>
        )}
        {preview && (
          <button className="secondary" onClick={preview}>
            <Eye />
            Preview
          </button>
        )}
        {((savedCopy && checked === undefined) || (incoming && remote && verified)) && (
            <button className="primary" onClick={save}>
              <Download />
              Save file
            </button>
          )}
        {savedCopy && checked === undefined && (
          <button className="secondary" onClick={() => picker.current?.click()}>
            Verify saved file
          </button>
        )}
      </div>
      <input
        ref={picker}
        type="file"
        hidden
        aria-label="Select file for verification"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f && incoming) void choose(f);
          else if (f) void control("Checking original file…", () => choose(f));
          e.target.value = "";
        }}
      />
    </article>
  );
}
