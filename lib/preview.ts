// What a file looks like inside the app, and the small readers behind its preview.
// Everything runs in the browser: files are never sent anywhere to be previewed.
import { unzipSync } from "fflate";

export type Kind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "markdown"
  | "json"
  | "csv"
  | "text"
  | "docx"
  | "xlsx"
  | "zip"
  | "none";

const byExtension: Record<string, Kind> = {};
const add = (kind: Kind, list: string) =>
  list.split(" ").forEach((ext) => (byExtension[ext] = kind));
// SVG is only ever shown through <img>, where its scripts do not run.
add("image", "jpg jpeg png gif webp avif bmp ico svg");
add("video", "mp4 webm mov m4v ogv");
add("audio", "mp3 m4a aac wav ogg oga flac opus");
add("pdf", "pdf");
add("markdown", "md markdown");
add("json", "json");
add("csv", "csv tsv");
// Shown as plain text, never rendered or run, HTML included.
add(
  "text",
  "txt log env ini conf cfg toml yml yaml xml html htm css scss js mjs cjs ts tsx jsx py rb php java kt go rs c h cpp hpp cs swift sh bash zsh bat ps1 sql gradle properties gitignore dockerfile srt vtt",
);
add("docx", "docx");
add("xlsx", "xlsx");
add("zip", "zip");

export const extension = (name: string) => {
  const base = name.toLowerCase().split(/[\\/]/).pop() || "";
  // ".env" and "Dockerfile" have no dot-extension of their own.
  if (base.startsWith(".") && !base.slice(1).includes(".")) return base.slice(1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : base;
};

export function kindOf(name: string, type = ""): Kind {
  const kind = byExtension[extension(name)];
  if (kind) return kind;
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(type)) return "image";
  if (/^video\/(mp4|webm|quicktime)$/.test(type)) return "video";
  if (/^audio\//.test(type)) return "audio";
  if (type === "application/pdf") return "pdf";
  if (type === "application/json") return "json";
  if (/^text\//.test(type)) return "text";
  return "none";
}

export const LABELS: Record<Kind, string> = {
  image: "Image",
  video: "Video",
  audio: "Audio",
  pdf: "PDF document",
  markdown: "Markdown",
  json: "JSON",
  csv: "Spreadsheet (CSV)",
  text: "Text",
  docx: "Word document",
  xlsx: "Excel workbook",
  zip: "ZIP archive",
  none: "File",
};

// Byte-based previews read the whole file into memory; media streams instead.
export const MAX_PREVIEW_BYTES = 200 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;
export const MAX_ROWS = 500;
export const MAX_COLUMNS = 50;
export const MAX_ENTRIES = 2000;
export const streams = (kind: Kind) =>
  kind === "image" || kind === "video" || kind === "audio";

// RFC 4180-style CSV: quoted fields may hold separators, quotes ("") and line breaks.
export function parseCsv(text: string, sep = ",", maxRows = MAX_ROWS) {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === sep) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if ((field || row.length) && rows.length < maxRows) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// "B12" -> [11, 1]
export function cellIndex(ref: string) {
  const m = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]) col = col * 26 + ch.charCodeAt(0) - 64;
  return [Number(m[2]) - 1, col - 1] as const;
}
// 0 -> "A", 27 -> "AB"
export function columnName(i: number) {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26))
    s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

const xml = (bytes?: Uint8Array) =>
  bytes
    ? new DOMParser().parseFromString(new TextDecoder().decode(bytes), "application/xml")
    : null;
const text = (el: Element | null | undefined) =>
  [...(el?.getElementsByTagName("t") || [])].map((t) => t.textContent || "").join("");

export type Sheet = { name: string; rows: string[][]; truncated: boolean };

// Reads the values of an .xlsx workbook (an Office Open XML zip). Formatting, formulas and
// charts are left out: this is a quick look, not a spreadsheet editor.
export function readXlsx(bytes: Uint8Array): Sheet[] {
  const files = unzipSync(bytes, {
    filter: (f) =>
      f.name === "xl/workbook.xml" ||
      f.name === "xl/_rels/workbook.xml.rels" ||
      f.name === "xl/sharedStrings.xml" ||
      f.name.startsWith("xl/worksheets/sheet"),
  });
  const workbook = xml(files["xl/workbook.xml"]);
  if (!workbook) throw Error("This is not an Excel workbook.");
  const rels = new Map<string, string>();
  for (const r of xml(files["xl/_rels/workbook.xml.rels"])?.getElementsByTagName("Relationship") || [])
    rels.set(r.getAttribute("Id") || "", r.getAttribute("Target") || "");
  const shared = [...(xml(files["xl/sharedStrings.xml"])?.getElementsByTagName("si") || [])].map(
    (si) => text(si),
  );
  const sheets: Sheet[] = [];
  for (const s of workbook.getElementsByTagName("sheet")) {
    const id = s.getAttribute("r:id") || s.getAttributeNS(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      "id",
    );
    const target = (rels.get(id || "") || "").replace(/^\/?xl\//, "");
    const doc = xml(files["xl/" + target]);
    if (!doc) continue;
    const rows: string[][] = [];
    let truncated = false;
    for (const c of doc.getElementsByTagName("c")) {
      const at = cellIndex(c.getAttribute("r") || "");
      if (!at) continue;
      const [r, col] = at;
      if (r >= MAX_ROWS || col >= MAX_COLUMNS) {
        truncated = true;
        continue;
      }
      const type = c.getAttribute("t");
      const v = c.getElementsByTagName("v")[0]?.textContent ?? "";
      const value =
        type === "s"
          ? shared[Number(v)] ?? ""
          : type === "inlineStr"
            ? text(c.getElementsByTagName("is")[0])
            : type === "b"
              ? v === "1" ? "TRUE" : "FALSE"
              : v;
      while (rows.length <= r) rows.push([]);
      const row = rows[r];
      while (row.length < col) row.push("");
      row[col] = value;
    }
    sheets.push({ name: s.getAttribute("name") || "Sheet " + (sheets.length + 1), rows, truncated });
  }
  if (!sheets.length) throw Error("No sheets found in this workbook.");
  return sheets;
}

export type Entry = { name: string; size: number; folder: boolean };

// Lists a zip's contents from its directory, without unpacking anything.
export function listZip(bytes: Uint8Array) {
  const entries: Entry[] = [];
  let total = 0,
    count = 0;
  unzipSync(bytes, {
    filter: (f) => {
      count++;
      total += f.originalSize;
      if (entries.length < MAX_ENTRIES)
        entries.push({ name: f.name, size: f.originalSize, folder: f.name.endsWith("/") });
      return false;
    },
  });
  return { entries, total, count };
}

// Keeps the safe parts of the HTML a Word document converts to. Anything not listed is
// unwrapped (its text stays), and every attribute except checked links and images is dropped.
const ALLOWED = new Set(
  "P H1 H2 H3 H4 H5 H6 STRONG B EM I U S SUB SUP BR UL OL LI BLOCKQUOTE TABLE THEAD TBODY TR TH TD A IMG".split(
    " ",
  ),
);
const DROP = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "NOSCRIPT", "SVG", "MATH"]);
export function sanitizeHtml(html: string) {
  const doc = new DOMParser().parseFromString("<body>" + html + "</body>", "text/html");
  const clean = (node: Element) => {
    for (const child of [...node.children]) {
      if (DROP.has(child.tagName)) {
        child.remove();
        continue;
      }
      clean(child);
      if (!ALLOWED.has(child.tagName)) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      const href = child.getAttribute("href"),
        src = child.getAttribute("src");
      for (const attr of [...child.attributes]) child.removeAttribute(attr.name);
      if (child.tagName === "A" && href && /^(https?:|mailto:)/i.test(href)) {
        child.setAttribute("href", href);
        child.setAttribute("target", "_blank");
        child.setAttribute("rel", "noopener noreferrer");
      }
      if (child.tagName === "IMG") {
        if (src && /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(src))
          child.setAttribute("src", src);
        else child.remove();
      }
    }
  };
  clean(doc.body);
  return doc.body.innerHTML;
}
