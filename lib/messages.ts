// Short texts between paired devices: notes, links, one-time codes, .env contents.
export type MessageState = "sending" | "sent" | "delivered" | "failed";
export type Message = {
  id: string;
  from: string;
  to: string;
  text: string;
  secret: boolean;
  at: number;
  // Set on this device only: how far its own message got.
  state?: MessageState;
  // Nearby: the sending device's name, filled in by the host laptop.
  fromName?: string;
};

// Enough for a long .env file; anything bigger belongs in a file transfer.
export const MAX_TEXT = 32_000;
// Messages kept per device and session.
export const KEEP = 100;

const ID = /^[a-f0-9-]{8,64}$/;

// Checks a message that arrived from another device before it is shown.
export function validMessage(raw: unknown): raw is Message {
  const m = raw as Message;
  return (
    !!m &&
    typeof m === "object" &&
    typeof m.id === "string" &&
    ID.test(m.id) &&
    typeof m.from === "string" &&
    m.from.length <= 64 &&
    typeof m.to === "string" &&
    m.to.length <= 64 &&
    typeof m.text === "string" &&
    m.text.trim().length > 0 &&
    m.text.length <= MAX_TEXT &&
    typeof m.secret === "boolean" &&
    Number.isSafeInteger(m.at) &&
    m.at > 0
  );
}

// A one-time code in a short text: "482913", "Your code is 482 913", "OTP: 4821".
// Long texts and texts full of numbers are not codes.
export function findCode(text: string) {
  // .env files and notes are full of numbers (ports, versions) that are not codes.
  if (text.length > 200 || isBlock(text)) return "";
  // Not part of a longer number, a decimal, a time, a date or a range: "12.50", "10:30",
  // "2026-12-16" and phone numbers are skipped. A full stop after the code is fine.
  const candidates = [
    ...text.matchAll(/(?<!\d|\d[.,:/-])(\d{3}[ -]?\d{3}|\d{4,8})(?!\d|[.,:/-]\d)/g),
  ]
    .map((m) => m[1].replace(/[ -]/g, ""))
    .filter((c) => c.length >= 4 && c.length <= 8)
    // A lone year is not a code unless the text says it is one.
    .filter((c) => !/^(19|20)\d\d$/.test(c) || /code|otp|pin|passcode|verif/i.test(text));
  // With several numbers there is no telling which one is the code.
  return candidates.length === 1 ? candidates[0] : "";
}

// The first web link in the text.
export function findLink(text: string) {
  const m = /\bhttps?:\/\/[^\s<>"'`]+/i.exec(text);
  if (!m) return "";
  // Leave out punctuation that usually ends a sentence rather than the link.
  const link = m[0].replace(/[),.;:!?\]]+$/, "");
  try {
    return new URL(link).href;
  } catch {
    return "";
  }
}

// Code-like text reads best in monospace: .env lines, JSON, indented code. Prose with line
// breaks (paragraphs, lists, headings) stays in the normal font.
// "key: value" counts only in multi-line text: alone it reads like "OTP: 7391".
const codeLine = (line: string, multi: boolean) =>
  /^\s*(export\s+)?[A-Za-z_][\w.-]*\s*=\s*\S*$/.test(line) || // KEY=VALUE
  (multi && /^\s*[A-Za-z_][\w.-]*:\s*\S*$/.test(line)) || // key: value
  /^(\s{2,}|\t)\S/.test(line) || // indented
  /[{};]\s*$|^\s*[{}[\]<]/.test(line) || // braces, semicolons, tags
  /^\s*(\/\/|#!|\$ )/.test(line); // comments, shebang, shell prompt
export function isBlock(text: string) {
  const lines = text.split("\n").filter((l) => l.trim());
  const multi = lines.length > 1;
  return !!lines.length && lines.filter((l) => codeLine(l, multi)).length / lines.length >= 0.5;
}
// Text written in Markdown (headings, lists, **bold**, `code`) is shown formatted.
export function isMarkdown(text: string) {
  return /^(#{1,3}\s+\S|\s*[-*•]\s+\S|\s*\d+[.)]\s+\S)|\*\*[^*\n]+\*\*|`[^`\n]+`/m.test(text);
}
// Long texts open folded, with a "Show more" button.
export function isLong(text: string) {
  return text.length > 900 || text.split("\n").length > 14;
}

// Short, single-line preview for notifications.
export function preview(m: Message) {
  if (m.secret) return "Secret message";
  const line = m.text.trim().replace(/\s+/g, " ");
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
}

// Copies text during a tap. Plain-HTTP pages (Nearby) have no async clipboard, so fall back to
// a selected textarea and the copy command, which browsers still allow inside a user gesture.
export async function copyText(text: string) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  area.style.top = "0";
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {}
  area.remove();
  return ok;
}
