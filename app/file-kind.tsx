"use client";
import { useEffect, useState } from "react";
import {
  Eye,
  File as FileGeneric,
  FileArchive,
  FileAudio,
  FileBraces,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  X,
} from "lucide-react";
import { size } from "../lib/client";
import { kindOf, type Kind } from "../lib/preview";

const ICONS: Record<Kind, typeof FileGeneric> = {
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  markdown: FileText,
  json: FileBraces,
  csv: FileSpreadsheet,
  text: FileCode2,
  docx: FileText,
  xlsx: FileSpreadsheet,
  zip: FileArchive,
  none: FileGeneric,
};
// Colour families: PDF red, Word blue, sheets green, archives amber, media violet.
export const TONES: Record<Kind, string> = {
  image: "media",
  video: "media",
  audio: "media",
  pdf: "pdf",
  markdown: "text",
  json: "text",
  csv: "sheet",
  text: "text",
  docx: "doc",
  xlsx: "sheet",
  zip: "archive",
  none: "plain",
};

export function KindIcon({ kind, className = "" }: { kind: Kind; className?: string }) {
  const Icon = ICONS[kind];
  return (
    <span className={"kind-icon tone-" + TONES[kind] + " " + className} aria-hidden="true">
      <Icon />
    </span>
  );
}

// A file chosen for sending: a real thumbnail for images, a coloured type icon otherwise.
export function FileChip({
  file,
  onPreview,
  onRemove,
  disabled,
}: {
  file: File;
  onPreview: () => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const kind = kindOf(file.name, file.type);
  const [thumb, setThumb] = useState("");
  useEffect(() => {
    if (kind !== "image" || file.size > 30 * 1024 * 1024) return;
    const url = URL.createObjectURL(file);
    setThumb(url);
    return () => URL.revokeObjectURL(url);
  }, [file, kind]);
  return (
    <div className="file-chip">
      <button
        type="button"
        className="file-chip-main"
        onClick={onPreview}
        aria-label={"Preview " + file.name}
      >
        {thumb ? (
          <img className="file-chip-thumb" src={thumb} alt="" />
        ) : (
          <KindIcon kind={kind} />
        )}
        <span className="file-chip-text">
          <strong>{file.name}</strong>
          <small>
            {size(file.size)} · <Eye /> Preview
          </small>
        </span>
      </button>
      <button
        type="button"
        className="file-chip-remove"
        aria-label={"Remove " + file.name}
        disabled={disabled}
        onClick={onRemove}
      >
        <X />
      </button>
    </div>
  );
}
