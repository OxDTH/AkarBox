import { useEffect, useRef, useState, type ReactNode } from "react";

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
