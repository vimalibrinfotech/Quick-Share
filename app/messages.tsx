"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  ClipboardPaste,
  Clock,
  Copy,
  ExternalLink,
  EyeOff,
  FileCode2,
  KeyRound,
  Link2,
  Lock,
  LockOpen,
  MessagesSquare,
  RotateCw,
  SendHorizontal,
  ShieldCheck,
  Trash2,
  Wifi,
} from "lucide-react";
import {
  MAX_TEXT,
  copyText,
  findCode,
  findLink,
  isBlock,
  isLong,
  isMarkdown,
  type Message,
} from "../lib/messages";

type Device = { id: string; name: string; online: boolean };
type Props = {
  messages: Message[];
  me: string;
  isRemote: boolean;
  // Whether a text can be sent now or queued for a reconnecting device.
  canSend: boolean;
  peerOnline: boolean;
  recipients: Device[];
  to: string;
  setTo: (id: string) => void;
  names: Record<string, string>;
  onSend: (text: string, secret: boolean) => Promise<void>;
  onRetry: (id: string) => void;
  onClear: () => void;
  onWorkspace: () => void;
};

const time = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (at: number) => {
  const d = new Date(at),
    today = new Date();
  if (d.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
};
// 482913 reads better as 482 913.
const spaced = (code: string) =>
  code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : code;

// Splits text into plain parts and clickable web links.
function Linked({ text }: { text: string }) {
  const parts = text.split(/(\bhttps?:\/\/[^\s<>"'`]+)/gi);
  return (
    <>
      {parts.map((part, i) => {
        const link = i % 2 === 1 ? findLink(part) : "";
        return link ? (
          <a key={i} href={link} target="_blank" rel="noopener noreferrer">
            {part}
          </a>
        ) : (
          part
        );
      })}
    </>
  );
}

// **bold** and `code` inside a line; everything else keeps clickable links.
function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
        i % 2 === 0 ? (
          <Linked key={i} text={part} />
        ) : part.startsWith("**") ? (
          <strong key={i}>{part.slice(2, -2)}</strong>
        ) : (
          <code key={i}>{part.slice(1, -1)}</code>
        ),
      )}
    </>
  );
}

// A small, safe Markdown view: headings, bullet and numbered lists, paragraphs. It builds
// React elements only (no HTML), and Copy still copies the text exactly as it was sent.
function Rich({ text }: { text: string }) {
  type Block =
    | { kind: "h"; level: number; text: string }
    | { kind: "ul" | "ol"; items: string[] }
    | { kind: "p"; lines: string[] };
  const blocks: Block[] = [];
  for (const line of text.split("\n")) {
    const heading = /^(#{1,3})\s+(.*)$/.exec(line),
      bullet = /^\s*[-*•]\s+(.*)$/.exec(line),
      number = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const last = blocks[blocks.length - 1];
    if (heading) blocks.push({ kind: "h", level: heading[1].length, text: heading[2] });
    else if (bullet || number) {
      const kind = bullet ? "ul" : "ol",
        item = (bullet || number)![1];
      if (last?.kind === kind) last.items.push(item);
      else blocks.push({ kind, items: [item] });
    } else if (!line.trim()) blocks.push({ kind: "p", lines: [] });
    else if (last?.kind === "p" && last.lines.length) last.lines.push(line);
    else blocks.push({ kind: "p", lines: [line] });
  }
  return (
    <div className="bubble-rich">
      {blocks.map((b, i) =>
        b.kind === "h" ? (
          <p key={i} className={"md-h md-h" + b.level}>
            <Inline text={b.text} />
          </p>
        ) : b.kind === "p" ? (
          b.lines.length > 0 && (
            <p key={i}>
              {b.lines.map((l, j) => (
                <span key={j}>
                  {j > 0 && <br />}
                  <Inline text={l} />
                </span>
              ))}
            </p>
          )
        ) : b.kind === "ul" ? (
          <ul key={i}>
            {b.items.map((t, j) => (
              <li key={j}>
                <Inline text={t} />
              </li>
            ))}
          </ul>
        ) : (
          <ol key={i}>
            {b.items.map((t, j) => (
              <li key={j}>
                <Inline text={t} />
              </li>
            ))}
          </ol>
        ),
      )}
    </div>
  );
}

export default function Messages(props: Props) {
  const { messages, me, isRemote, canSend, peerOnline } = props;
  const [draft, setDraft] = useState(""),
    [secret, setSecret] = useState(false),
    [sending, setSending] = useState(false),
    [failure, setFailure] = useState(""),
    [copied, setCopied] = useState(""),
    [revealed, setRevealed] = useState<Set<string>>(new Set()),
    [expanded, setExpanded] = useState<Set<string>>(new Set()),
    [confirmClear, setConfirmClear] = useState(false);
  const thread = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    pinned = useRef(true);
  const canPaste =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    !!navigator.clipboard?.readText;
  const over = draft.length > MAX_TEXT;

  // Follow new messages while the reader is at the bottom; always follow our own.
  useLayoutEffect(() => {
    const el = thread.current;
    const last = messages[messages.length - 1];
    if (el && (pinned.current || last?.from === me)) el.scrollTop = el.scrollHeight;
  }, [messages, me]);
  // Secrets hide again whenever the page goes to the background.
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState === "hidden") setRevealed(new Set());
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(""), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (!confirmClear) return;
    const t = setTimeout(() => setConfirmClear(false), 3000);
    return () => clearTimeout(t);
  }, [confirmClear]);
  // Grow the box with its text, up to about eight lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 210) + "px";
  }, [draft]);

  async function send() {
    const text = draft;
    if (!text.trim() || over || sending || !canSend) return;
    setSending(true);
    setFailure("");
    try {
      await props.onSend(text, secret);
      setDraft("");
      setSecret(false);
      pinned.current = true;
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "Could not send.");
    } finally {
      setSending(false);
      input.current?.focus();
    }
  }
  async function copy(key: string, text: string) {
    if (await copyText(text)) setCopied(key);
    else setFailure("Copy is blocked here. Press and hold the text to copy it.");
  }
  async function paste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setDraft((d) => (d ? d + (d.endsWith("\n") ? "" : "\n") + text : text));
      input.current?.focus();
    } catch {
      setFailure("Allow clipboard access, or paste with a long press.");
    }
  }
  const reveal = (id: string, show: boolean) =>
    setRevealed((r) => {
      const next = new Set(r);
      if (show) next.add(id);
      else next.delete(id);
      return next;
    });

  const groupNames = !isRemote && props.recipients.length > 1;
  let lastDay = "";
  return (
    <section className="panel chat" aria-label="Messages">
      <div className="chat-head">
        <span className={"pill " + (isRemote ? "good" : "")}>
          {isRemote ? <ShieldCheck /> : <Wifi />}
          {isRemote ? "End-to-end encrypted" : "Stays on your Wi-Fi"}
        </span>
        <span className={"chat-peer " + (peerOnline ? "online" : "")}>
          <span className="dot" aria-hidden="true" />
          {peerOnline
            ? isRemote
              ? "Other device connected"
              : "Connected"
            : canSend
              ? "Reconnecting… messages will wait"
              : "Not connected"}
        </span>
        {!isRemote && props.recipients.length > 0 && (
          <label className="chat-to">
            To
            <select
              aria-label="Send message to"
              value={props.to}
              onChange={(e) => props.setTo(e.target.value)}
            >
              {props.recipients.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.online ? "" : " · offline"}
                </option>
              ))}
            </select>
          </label>
        )}
        {messages.length > 0 && (
          <button
            className={"ghost chat-clear " + (confirmClear ? "armed" : "")}
            onClick={() => {
              if (!confirmClear) return setConfirmClear(true);
              setConfirmClear(false);
              setRevealed(new Set());
              props.onClear();
            }}
          >
            <Trash2 />
            {confirmClear ? "Tap again to clear" : "Clear"}
          </button>
        )}
      </div>

      <div
        className="chat-thread"
        ref={thread}
        role="log"
        aria-live="polite"
        aria-label="Message history"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
      >
        {messages.length === 0 ? (
          <div className="chat-empty">
            <span className="chat-empty-icon">
              <MessagesSquare />
            </span>
            <strong>Send text between your devices</strong>
            <p>
              Paste it here and it appears on the other device, ready to copy.
              Nothing is stored on a server.
            </p>
            <div className="chat-hints" aria-hidden="true">
              <span>
                <KeyRound /> One-time codes
              </span>
              <span>
                <Link2 /> Links
              </span>
              <span>
                <FileCode2 /> .env &amp; notes
              </span>
            </div>
          </div>
        ) : (
          messages.map((m) => {
            const mine = m.from === me;
            const hidden = m.secret && !revealed.has(m.id);
            const code = hidden ? "" : findCode(m.text);
            const link = hidden ? "" : findLink(m.text);
            const block = isBlock(m.text);
            const long = isLong(m.text);
            const folded = long && !expanded.has(m.id);
            const onlyCode = !!code && m.text.replace(/[\s-]/g, "") === code;
            const today = day(m.at);
            const separator = today !== lastDay;
            lastDay = today;
            return (
              <div key={m.id} className="chat-row-wrap">
                {separator && (
                  <div className="chat-day">
                    <span>{today}</span>
                  </div>
                )}
                <div className={"chat-row " + (mine ? "mine" : "theirs")}>
                  <div className={"bubble " + ((block || long) && !hidden ? "wide" : "")}>
                    {!mine && groupNames && (
                      <span className="bubble-from">
                        {props.names[m.from] || m.fromName || "Device"}
                      </span>
                    )}
                    {hidden ? (
                      <button
                        className="secret-veil"
                        onClick={() => reveal(m.id, true)}
                        aria-label="Hidden secret message. Reveal it"
                      >
                        {/* Placeholder dots, not the text: nothing to read in a screenshot. */}
                        <span aria-hidden="true">
                          {"•".repeat(Math.min(Math.max(m.text.length, 6), 28))}
                        </span>
                        <em>
                          <Lock /> Secret · tap to reveal
                        </em>
                      </button>
                    ) : (
                      <>
                        {code && (
                          <div className="otp">
                            <span className="otp-label">
                              <KeyRound /> Code
                            </span>
                            <strong aria-label={"Code " + code.split("").join(" ")}>
                              {spaced(code)}
                            </strong>
                            <button
                              className="otp-copy"
                              onClick={() => void copy(m.id + ":code", code)}
                            >
                              {copied === m.id + ":code" ? <Check /> : <Copy />}
                              {copied === m.id + ":code" ? "Copied" : "Copy code"}
                            </button>
                          </div>
                        )}
                        {!onlyCode && (
                          <div className={"bubble-body " + (folded ? "folded" : "")}>
                            {block ? (
                              <pre className="bubble-block">{m.text}</pre>
                            ) : isMarkdown(m.text) ? (
                              <Rich text={m.text} />
                            ) : (
                              <p className="bubble-text">
                                <Linked text={m.text} />
                              </p>
                            )}
                          </div>
                        )}
                        {long && !onlyCode && (
                          <button
                            className="bubble-more"
                            aria-expanded={!folded}
                            onClick={() =>
                              setExpanded((x) => {
                                const next = new Set(x);
                                if (folded) next.add(m.id);
                                else next.delete(m.id);
                                return next;
                              })
                            }
                          >
                            {folded ? <ChevronDown /> : <ChevronUp />}
                            {folded
                              ? "Show more · " + m.text.length.toLocaleString() + " characters"
                              : "Show less"}
                          </button>
                        )}
                      </>
                    )}
                    <span className="bubble-meta">
                      {m.secret && <Lock aria-label="Secret" />}
                      <time dateTime={new Date(m.at).toISOString()}>{time(m.at)}</time>
                      {mine &&
                        (m.state === "delivered" ? (
                          <CheckCheck className="tick delivered" aria-label="Delivered" />
                        ) : m.state === "sent" ? (
                          <Check className="tick" aria-label="Sent" />
                        ) : m.state === "failed" ? (
                          <CircleAlert className="tick failed" aria-label="Not sent" />
                        ) : (
                          <Clock className="tick" aria-label="Sending" />
                        ))}
                    </span>
                  </div>
                  <div className="bubble-actions">
                    {mine && m.state === "failed" && (
                      <button className="chip-button danger" onClick={() => props.onRetry(m.id)}>
                        <RotateCw /> Retry
                      </button>
                    )}
                    {!hidden && (
                      <button
                        className="chip-button"
                        onClick={() => void copy(m.id, m.text)}
                        aria-label={copied === m.id ? "Copied" : "Copy message"}
                      >
                        {copied === m.id ? <Check /> : <Copy />}
                        {copied === m.id ? "Copied" : "Copy"}
                      </button>
                    )}
                    {link && (
                      <a
                        className="chip-button"
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink /> Open
                      </a>
                    )}
                    {m.secret && !hidden && (
                      <button className="chip-button" onClick={() => reveal(m.id, false)}>
                        <EyeOff /> Hide
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {canSend ? (
        <form
          className={"composer " + (secret ? "secret" : "")}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            ref={input}
            rows={1}
            value={draft}
            aria-label="Message"
            placeholder={
              secret
                ? "Secret text: it stays blurred until the other device taps it"
                : "Type or paste a note, link, code or .env…"
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-bar">
            <button
              type="button"
              className="chip-button"
              aria-pressed={secret}
              onClick={() => setSecret(!secret)}
              title="Blur this message on the other device until it is tapped"
            >
              {secret ? <Lock /> : <LockOpen />}
              Secret
            </button>
            {canPaste && (
              <button type="button" className="chip-button" onClick={() => void paste()}>
                <ClipboardPaste />
                Paste
              </button>
            )}
            <span className="composer-space" />
            {draft.length > MAX_TEXT * 0.8 && (
              <small className={"composer-count " + (over ? "over" : "")}>
                {draft.length.toLocaleString()} / {MAX_TEXT.toLocaleString()}
              </small>
            )}
            <small className="composer-hint">Ctrl + Enter</small>
            <button
              type="submit"
              className="primary composer-send"
              aria-label="Send message"
              disabled={!draft.trim() || over || sending}
            >
              <SendHorizontal />
            </button>
          </div>
          {failure && (
            <p role="alert" className="composer-error">
              <CircleAlert /> {failure}
            </p>
          )}
        </form>
      ) : (
        <div className="composer-off">
          <span>
            <Wifi /> Connect a device in Workspace to send messages.
          </span>
          <button className="secondary" onClick={props.onWorkspace}>
            Go to Workspace
          </button>
        </div>
      )}
    </section>
  );
}
