"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CircleAlert,
  Download,
  File as FileGeneric,
  Folder,
  LoaderCircle,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { size } from "../lib/client";
import {
  LABELS,
  MAX_PREVIEW_BYTES,
  MAX_TEXT_BYTES,
  columnName,
  extension,
  kindOf,
  listZip,
  parseCsv,
  readXlsx,
  sanitizeHtml,
  streams,
  type Entry,
  type Kind,
  type Sheet,
} from "../lib/preview";
import { KindIcon } from "./file-kind";
import { Rich } from "./rich";

export type PreviewSource = {
  name: string;
  size: number;
  type?: string;
  // A Blob (a picked File or browser storage) or a same-origin URL the browser can stream.
  load: () => Promise<Blob | string>;
  save?: () => void;
};

type Loaded =
  | { kind: "media"; url: string }
  | { kind: "pdf"; data: Uint8Array }
  | { kind: "text" | "markdown" | "json"; text: string; truncated: boolean }
  | { kind: "csv"; rows: string[][]; truncated: boolean }
  | { kind: "xlsx"; sheets: Sheet[] }
  | { kind: "docx"; html: string }
  | { kind: "zip"; entries: Entry[]; total: number; count: number }
  | { kind: "none" };

class TooLarge extends Error {}

async function bytesOf(src: Blob | string, limit = MAX_PREVIEW_BYTES, range?: number) {
  if (typeof src !== "string") {
    if (!range && src.size > limit) throw new TooLarge();
    return range ? src.slice(0, range) : src;
  }
  const r = await fetch(src, {
    cache: "no-store",
    headers: range ? { range: "bytes=0-" + (range - 1) } : {},
  });
  if (!r.ok) throw Error("The file is no longer available here.");
  if (!range && Number(r.headers.get("content-length")) > limit) throw new TooLarge();
  return r.blob();
}

async function load(kind: Kind, source: PreviewSource): Promise<Loaded> {
  const src = await source.load();
  if (streams(kind)) {
    // A blob URL for picked files and browser storage; a streamed URL for the laptop's copy.
    return { kind: "media", url: typeof src === "string" ? src : URL.createObjectURL(src) };
  }
  if (kind === "none") return { kind: "none" };
  if (kind === "text" || kind === "markdown" || kind === "json" || kind === "csv") {
    const blob = await bytesOf(src, MAX_PREVIEW_BYTES, MAX_TEXT_BYTES);
    const truncated = source.size > MAX_TEXT_BYTES;
    let text = await blob.text();
    if (kind === "csv") {
      const rows = parseCsv(text, extension(source.name) === "tsv" ? "\t" : ",");
      return { kind, rows, truncated: truncated || rows.length >= 500 };
    }
    if (kind === "json" && !truncated)
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {}
    return { kind, text, truncated };
  }
  const data = new Uint8Array(await (await bytesOf(src)).arrayBuffer());
  if (kind === "pdf") return { kind, data };
  if (kind === "xlsx") return { kind, sheets: readXlsx(data) };
  if (kind === "zip") return { kind, ...listZip(data) };
  // Word: the browser build of mammoth, sanitised before it reaches the page.
  const mammoth = (await import("mammoth/mammoth.browser.min.js")).default;
  const result = await mammoth.convertToHtml({ arrayBuffer: data.buffer });
  return { kind: "docx", html: sanitizeHtml(result.value) };
}

export default function Viewer({
  source,
  close,
}: {
  source: PreviewSource;
  close: () => void;
}) {
  const kind = kindOf(source.name, source.type);
  const [loaded, setLoaded] = useState<Loaded>();
  const [failure, setFailure] = useState("");
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true,
      blobUrl = "";
    setLoaded(undefined);
    setFailure("");
    load(kind, source)
      .then((l) => {
        if (l.kind === "media" && l.url.startsWith("blob:")) blobUrl = l.url;
        if (alive) setLoaded(l);
        else if (blobUrl) URL.revokeObjectURL(blobUrl);
      })
      .catch((e) => {
        if (!alive) return;
        setFailure(
          e instanceof TooLarge
            ? "This file is too large to preview here (over 200 MB). Save it and open it with an app."
            : "Couldn't preview this file. " + (e instanceof Error ? e.message : ""),
        );
      });
    return () => {
      alive = false;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [source, kind]);

  // Esc closes; the page behind does not scroll; focus returns where it was.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", key);
    document.documentElement.classList.add("viewer-open");
    return () => {
      document.removeEventListener("keydown", key);
      document.documentElement.classList.remove("viewer-open");
      before?.focus?.();
    };
  }, [close]);

  return (
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="viewer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <header className="viewer-bar">
        <KindIcon kind={kind} />
        <div className="viewer-title">
          <strong id="viewer-title">{source.name}</strong>
          <small>
            {size(source.size)} · {LABELS[kind]}
          </small>
        </div>
        {source.save && (
          <button className="secondary" onClick={source.save}>
            <Download />
            <span className="viewer-save-label">Save</span>
          </button>
        )}
        <button
          ref={closeButton}
          className="icon-button"
          aria-label="Close preview"
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="viewer-body">
        {failure ? (
          <div className="viewer-message">
            <CircleAlert />
            <p>{failure}</p>
          </div>
        ) : !loaded ? (
          <div className="viewer-message" role="status">
            <LoaderCircle className="spin" />
            <p>Opening preview…</p>
          </div>
        ) : (
          <Content loaded={loaded} kind={kind} source={source} />
        )}
      </div>
    </div>
  );
}

function Content({
  loaded,
  kind,
  source,
}: {
  loaded: Loaded;
  kind: Kind;
  source: PreviewSource;
}) {
  const [zoomed, setZoomed] = useState(false);
  const [sheet, setSheet] = useState(0);
  switch (loaded.kind) {
    case "media":
      return kind === "image" ? (
        <div className={"viewer-image " + (zoomed ? "zoomed" : "")}>
          <img
            src={loaded.url}
            alt={source.name}
            onClick={() => setZoomed(!zoomed)}
            title={zoomed ? "Fit to screen" : "Show actual size"}
          />
        </div>
      ) : kind === "video" ? (
        <video className="viewer-video" src={loaded.url} controls playsInline preload="metadata" />
      ) : (
        <div className="viewer-audio">
          <KindIcon kind="audio" className="big" />
          <strong>{source.name}</strong>
          <audio src={loaded.url} controls preload="metadata" />
        </div>
      );
    case "pdf":
      return <Pdf data={loaded.data} />;
    case "markdown":
      return (
        <article className="viewer-paper viewer-markdown">
          <Rich text={loaded.text} />
          {loaded.truncated && <Truncated />}
        </article>
      );
    case "text":
    case "json":
      return (
        <div className="viewer-text-wrap">
          <pre className="viewer-text">{loaded.text}</pre>
          {loaded.truncated && <Truncated />}
        </div>
      );
    case "csv":
      return (
        <div className="viewer-table-wrap">
          <Table rows={loaded.rows} headerRow />
          {loaded.truncated && <Truncated what="the first 500 rows" />}
        </div>
      );
    case "xlsx": {
      const current = loaded.sheets[Math.min(sheet, loaded.sheets.length - 1)];
      return (
        <div className="viewer-table-wrap">
          {loaded.sheets.length > 1 && (
            <div className="sheet-tabs" role="tablist" aria-label="Sheets">
              {loaded.sheets.map((s, i) => (
                <button
                  key={s.name + i}
                  role="tab"
                  aria-selected={i === sheet}
                  onClick={() => setSheet(i)}
                >
                  {s.name}
                </button>
              ))}
            </div>
          )}
          {current.rows.length ? (
            <Table rows={current.rows} letters />
          ) : (
            <p className="viewer-empty">This sheet is empty.</p>
          )}
          {current.truncated && <Truncated what="the first 500 rows and 50 columns" />}
        </div>
      );
    }
    case "docx":
      return (
        <article
          className="viewer-paper viewer-doc"
          // Sanitised by sanitizeHtml: only basic formatting, http(s) links and inline images.
          dangerouslySetInnerHTML={{ __html: loaded.html || "<p>This document has no text.</p>" }}
        />
      );
    case "zip":
      return (
        <div className="viewer-zip">
          <p className="viewer-zip-sum">
            {loaded.count.toLocaleString()} items · {size(loaded.total)} unpacked
          </p>
          <ul>
            {loaded.entries.map((e) => {
              const depth = e.name.replace(/\/$/, "").split("/").length - 1;
              const label = e.name.replace(/\/$/, "").split("/").pop();
              return (
                <li key={e.name} style={{ paddingLeft: 12 + depth * 18 }}>
                  {e.folder ? <Folder className="zip-folder" /> : <FileGeneric />}
                  <span>{label}</span>
                  {!e.folder && <small>{size(e.size)}</small>}
                </li>
              );
            })}
          </ul>
          {loaded.count > loaded.entries.length && <Truncated what="the first 2,000 items" />}
        </div>
      );
    default:
      return (
        <div className="viewer-message">
          <KindIcon kind="none" className="big" />
          <p>
            Preview isn&apos;t available for .{extension(source.name)} files.
            {source.save ? " Save it and open it with an app on this device." : ""}
          </p>
          {source.save && (
            <button className="primary" onClick={source.save}>
              <Download />
              Save file
            </button>
          )}
        </div>
      );
  }
}

function Truncated({ what = "the beginning of the file" }: { what?: string }) {
  return <p className="viewer-truncated">Showing {what}. Save the file to see all of it.</p>;
}

function Table({ rows, headerRow, letters }: { rows: string[][]; headerRow?: boolean; letters?: boolean }) {
  const width = Math.max(...rows.map((r) => r.length), 1);
  const head = headerRow ? rows[0] : undefined;
  const body = headerRow ? rows.slice(1) : rows;
  return (
    <table className="viewer-table">
      <thead>
        <tr>
          <th className="corner" />
          {Array.from({ length: width }, (_, i) => (
            <th key={i}>{head ? head[i] ?? "" : letters ? columnName(i) : i + 1}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body.map((r, i) => (
          <tr key={i}>
            <th>{i + (headerRow ? 2 : 1)}</th>
            {Array.from({ length: width }, (_, j) => (
              <td key={j}>{r[j] ?? ""}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// PDF pages render into canvases only when they scroll into view, at the viewer's width.
type PdfDoc = import("pdfjs-dist").PDFDocumentProxy;
function Pdf({ data }: { data: Uint8Array }) {
  const [doc, setDoc] = useState<PdfDoc>();
  const [failure, setFailure] = useState("");
  const [zoom, setZoom] = useState(1);
  const [current, setCurrent] = useState(1);
  const [ratio, setRatio] = useState(1.414);
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true,
      opened: PdfDoc | undefined;
    (async () => {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
        import.meta.url,
      ).toString();
      // pdf.js copies the bytes to its worker; keep our own copy intact.
      opened = await pdfjs.getDocument({ data: data.slice() }).promise;
      const first = (await opened.getPage(1)).getViewport({ scale: 1 });
      if (!alive) return void opened.loadingTask.destroy();
      setRatio(first.height / first.width);
      setDoc(opened);
    })().catch((e) => alive && setFailure("Couldn't open this PDF. " + (e?.message || "")));
    return () => {
      alive = false;
      void opened?.loadingTask.destroy();
    };
  }, [data]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(el.clientWidth - 24, 900));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc]);
  if (failure)
    return (
      <div className="viewer-message">
        <CircleAlert />
        <p>{failure}</p>
      </div>
    );
  if (!doc)
    return (
      <div className="viewer-message" role="status">
        <LoaderCircle className="spin" />
        <p>Opening PDF…</p>
      </div>
    );
  const pageWidth = Math.max(200, width * zoom);
  return (
    <div className="viewer-pdf" ref={box}>
      <div className="pdf-tools">
        <span aria-live="polite">
          Page {current} / {doc.numPages}
        </span>
        <button
          className="icon-button"
          aria-label="Zoom out"
          disabled={zoom <= 0.5}
          onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}
        >
          <ZoomOut />
        </button>
        <button
          className="icon-button"
          aria-label="Zoom in"
          disabled={zoom >= 3}
          onClick={() => setZoom((z) => Math.min(3, z + 0.25))}
        >
          <ZoomIn />
        </button>
      </div>
      {width > 0 &&
        Array.from({ length: doc.numPages }, (_, i) => (
          <PdfPage
            key={i}
            doc={doc}
            number={i + 1}
            width={pageWidth}
            height={pageWidth * ratio}
            onSeen={setCurrent}
          />
        ))}
    </div>
  );
}

function PdfPage({
  doc,
  number,
  width,
  height,
  onSeen,
}: {
  doc: PdfDoc;
  number: number;
  width: number;
  height: number;
  onSeen: (n: number) => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting) setVisible(true);
        if (e.intersectionRatio > 0.5) onSeen(number);
      },
      { rootMargin: "400px 0px", threshold: [0, 0.5] },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [number, onSeen]);
  useEffect(() => {
    if (!visible || !canvas.current) return;
    let task: { cancel(): void; promise: Promise<void> } | undefined,
      alive = true;
    void (async () => {
      const page = await doc.getPage(number);
      if (!alive || !canvas.current) return;
      const base = page.getViewport({ scale: 1 });
      const scale = width / base.width;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: scale * dpr });
      const c = canvas.current;
      c.width = Math.floor(viewport.width);
      c.height = Math.floor(viewport.height);
      task = page.render({ canvas: c, viewport });
      await task.promise;
      if (alive) setDrawn(true);
    })().catch(() => {});
    return () => {
      alive = false;
      task?.cancel();
    };
  }, [visible, doc, number, width]);
  return (
    <div
      ref={holder}
      className={"pdf-page " + (drawn ? "drawn" : "")}
      style={{ width, height }}
      aria-label={"Page " + number}
    >
      <canvas ref={canvas} style={{ width, height }} />
    </div>
  );
}
