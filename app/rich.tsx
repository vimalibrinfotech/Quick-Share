"use client";
import { findLink } from "../lib/messages";

// Splits text into plain parts and clickable web links.
export function Linked({ text }: { text: string }) {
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
export function Inline({ text }: { text: string }) {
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
export function Rich({ text }: { text: string }) {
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
