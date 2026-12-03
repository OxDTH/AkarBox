import { useEffect, useRef, useState, type ReactNode } from "react";
import { UploadIcon } from "./icons";

/** Drag-and-drop handlers for any element, plus a "files are over me" flag. */
export function useFileDrop(onFiles: (files: File[]) => void, disabled = false) {
  const [over, setOver] = useState(false);
  return {
    over,
    handlers: {
      onDragOver: (e: React.DragEvent) => {
        if (disabled) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: (e: React.DragEvent) => {
        // Ignore leaving into a child element.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        setOver(false);
        const files = [...e.dataTransfer.files];
        if (files.length && !disabled) onFiles(files);
      },
    },
  };
}

/** A hidden file input you can open from any button. */
export function useFilePicker(onFiles: (files: File[]) => void, { multiple = true, accept }: { multiple?: boolean; accept?: string } = {}) {
  const ref = useRef<HTMLInputElement>(null);
  const input = (
    <input
      ref={ref}
      type="file"
      hidden
      multiple={multiple}
      accept={accept}
      onChange={(e) => {
        const files = [...(e.target.files ?? [])];
        if (files.length) onFiles(files);
        e.target.value = "";
      }}
    />
  );
  return { input, open: () => ref.current?.click() };
}

export function Progress({ upload, label }: { upload: number; label?: boolean }) {
  const uploading = upload < 1;
  const text = uploading ? `Uploading ${Math.round(upload * 100)}%` : "Converting";
  return (
    <div className="progress" role="status" aria-label={text}>
      <div className="bar">
        <div className={"fill" + (uploading ? "" : " busy")} style={{ width: uploading ? `${upload * 100}%` : undefined }} />
      </div>
      {label !== false && <span className="muted small">{text}</span>}
    </div>
  );
}

export function Notice({ kind, children }: { kind: "error" | "info"; children: ReactNode }) {
  return (
    <div className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

/**
 * A modal built on the native <dialog> element: focus is trapped inside,
 * Escape closes it, and clicking the backdrop closes it too.
 */
export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={"modal frame" + (wide ? " wide" : "")}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal-body">
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" />
            </svg>
          </button>
        </div>
        {open && children}
      </div>
    </dialog>
  );
}

/** The big "Select your file" box: an upload icon, a title, a button, and drop support. */
export function DropBox({ title, hint, button, onFiles, accept, multiple = true }: { title: string; hint: string; button: string; onFiles: (files: File[]) => void; accept?: string; multiple?: boolean }) {
  const picker = useFilePicker(onFiles, { multiple, accept });
  const drop = useFileDrop(onFiles);
  return (
    <section className={"dropbox frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label={title}>
      {picker.input}
      <UploadIcon />
      <div className="dropbox-text">
        <h2>{title}</h2>
        <p className="muted">{hint}</p>
      </div>
      <button className="button primary large" onClick={picker.open}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="M4 1.75h5l3 3v9.5H4z" />
          <path d="M8 7v5M5.5 9.5h5" />
        </svg>
        {button}
      </button>
    </section>
  );
}

/**
 * Files from a paste (Ctrl+V / Cmd+V).
 *
 * Browsers disagree on where pasted files live: Chrome fills `clipboardData.files`,
 * while Safari and some macOS copy flows only expose them through
 * `clipboardData.items` (and sometimes with an empty MIME type). So read the
 * items first and fall back to `files`. Files with no MIME type are kept: the
 * server recognises the format from the file's bytes.
 */
export function clipboardFiles(data: DataTransfer | null, imagesOnly: boolean): File[] {
  if (!data) return [];
  const fromItems = [...data.items].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter((f): f is File => f !== null);
  const files = fromItems.length ? fromItems : [...data.files];
  const wanted = imagesOnly ? files.filter((f) => f.type === "" || f.type.startsWith("image/")) : files;

  // Screenshots arrive with generic names ("image.png") or none: give them a
  // readable, unique one. Real file names (copied in Finder/Explorer) are kept.
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return wanted.map((f, i) => {
    if (f.name && !/^image\.\w+$/i.test(f.name)) return f;
    const ext = f.type.startsWith("image/") ? "." + f.type.slice(6).replace("jpeg", "jpg").replace("svg+xml", "svg") : "";
    return new File([f], `pasted-${stamp}${i ? `-${i + 1}` : ""}${ext}`, { type: f.type });
  });
}

/** Call `onFiles` when files are pasted anywhere on the page. Text pastes are left alone. */
export function usePasteFiles(onFiles: (files: File[]) => void, { enabled = true, imagesOnly = false } = {}) {
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => {
    if (!enabled) return;
    const onPaste = (e: ClipboardEvent) => {
      const files = clipboardFiles(e.clipboardData, imagesOnly);
      if (files.length === 0) return; // plain text etc.: let the browser handle it
      e.preventDefault();
      latest.current(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [enabled, imagesOnly]);
}
