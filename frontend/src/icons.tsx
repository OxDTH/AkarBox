import type { Category } from "./api";

/** Simple line icons drawn for AkarBox (file shapes per kind of content). */
export function FileIcon({ category, size = 28 }: { category?: Category | "pdf"; size?: number }) {
  return (
    <svg className="file-icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d="M6 2.75h8l4.25 4.25v14.25H6z" />
      <path d="M14 2.75V7h4.25" />
      {category === "image" && <path d="M8.5 18l3-3.5 2 2 1.5-1.5 1.5 3z" />}
      {category === "audio" && <path d="M11 17.5a1.25 1.25 0 1 1 0-.01M12.25 17.5v-6l3 1" />}
      {category === "video" && <path d="M10.5 11.5v6l4.5-3z" />}
      {(category === "document" || category === "ebook") && <path d="M9 11h6M9 14h6M9 17h4" />}
      {category === "pdf" && <path d="M8.75 17.5v-5h1.75a1.25 1.25 0 0 1 0 2.5H8.75M13.25 12.5v5M13.25 12.5h2.5M13.25 15h2" />}
      {category === "spreadsheet" && <path d="M8.5 11h7v6.5h-7zM8.5 14.25h7M12 11v6.5" />}
      {category === "presentation" && <path d="M8.5 11h7v4.5h-7zM12 15.5v2" />}
      {category === "archive" && <path d="M11 3v2h1.5v2H11v2h1.5v2H11v2.5h2v4h-2z" />}
      {!category && <path d="M12 11v6M9 14h6" />}
    </svg>
  );
}

export function UploadIcon() {
  return (
    <svg className="upload-icon" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
      <path d="M15 34h-3a8 8 0 0 1-.6-16A11 11 0 0 1 33 15.5 9 9 0 0 1 36 34h-3" />
      <path d="M24 38V22M18 28l6-6 6 6" />
    </svg>
  );
}

export function ConvertArrows() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M5 9h12l-3.5-3.5M19 15H7l3.5 3.5" />
    </svg>
  );
}

export function Chevron({ dir = "down" }: { dir?: "down" | "right" }) {
  return (
    <svg className="chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d={dir === "down" ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4"} />
    </svg>
  );
}
