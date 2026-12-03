import { useEffect, useMemo, useRef, useState } from "react";
import type { Category, Format, Target } from "./api";
import { Modal } from "./components";
import { Chevron } from "./icons";
import { CATEGORY_LABELS } from "./util";

/** One pickable format. `same` marks "compress, keep the format". */
export interface Choice {
  ext: string;
  name: string;
  category: Category;
  same?: boolean;
  /** Text on the button, if not the extension (e.g. "KEEP FORMAT"). */
  label?: string;
}

const COMPRESS = "compress";
type Section = Category | typeof COMPRESS;

export const choicesFromTargets = (targets: Target[], source?: Format): Choice[] =>
  usable(targets, source).map((t) => ({ ...t.format, same: t.format.ext === source?.ext }));

/**
 * Search box, format types on the left, formats on the right. Used in the
 * hero's FROM/TO dropdowns and in each file's "Convert to" dialog.
 */
export function FormatPanel({ choices, current, onPick, first }: { choices: Choice[]; current: string | null; onPick: (ext: string) => void; first?: Category }) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);

  const sections = useMemo(() => {
    const map = new Map<Section, Choice[]>();
    for (const c of choices) {
      const key: Section = c.same ? COMPRESS : c.category;
      map.set(key, [...(map.get(key) ?? []), c]);
    }
    return [...map.entries()].sort(([a], [b]) => rank(a, first) - rank(b, first));
  }, [choices, first]);

  const initial = sections.find(([, list]) => list.some((c) => c.ext === current))?.[0] ?? sections[0]?.[0];
  const [active, setActive] = useState<Section | undefined>(initial);
  const q = query.trim().toLowerCase();
  const list = q ? choices.filter((c) => c.ext.includes(q) || c.name.toLowerCase().includes(q)) : (sections.find(([s]) => s === active)?.[1] ?? []);

  return (
    <div className="format-panel">
      <label className="panel-search">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L14 14" />
        </svg>
        <span className="sr-only">Search formats</span>
        <input ref={search} placeholder="Search format" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="panel-body">
        {!q && (
          <nav className="panel-nav" aria-label="Format types">
            {sections.map(([s]) => (
              <button key={s} aria-current={s === active} onClick={() => setActive(s)}>
                <span>{s === COMPRESS ? "Make smaller" : CATEGORY_LABELS[s]}</span>
                {s === active && <Chevron dir="right" />}
              </button>
            ))}
          </nav>
        )}
        <div className="panel-grid">
          {list.length === 0 && <p className="muted small">No format matches “{query}”.</p>}
          {list.map((c) => (
            <button key={c.ext} aria-pressed={c.ext === current} title={c.same ? `${c.name}, smaller file` : c.name} onClick={() => onPick(c.ext)}>
              {c.label ?? c.ext.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The panel in a dialog, for a file in the list. */
export function FormatPicker({ open, onClose, source, targets, current, onPick }: { open: boolean; onClose: () => void; source?: Format; targets: Target[]; current: string | null; onPick: (ext: string) => void }) {
  return (
    <Modal open={open} onClose={onClose} title={source ? `Convert ${source.ext.toUpperCase()} to` : "Convert to"} wide>
      <FormatPanel
        choices={choicesFromTargets(targets, source)}
        current={current}
        first={source?.category}
        onPick={(ext) => {
          onPick(ext);
          onClose();
        }}
      />
    </Modal>
  );
}

/** The panel as a dropdown under a button. Escape or a click outside closes it. */
export function Dropdown({ onClose, children, align = "start" }: { onClose: () => void; children: React.ReactNode; align?: "start" | "end" }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onDown = (e: PointerEvent) => {
      const el = ref.current;
      if (el && !el.contains(e.target as Node) && !el.parentElement?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [onClose]);
  return (
    <div ref={ref} className={`dropdown ${align}`} role="dialog" aria-label="Choose a format">
      {children}
    </div>
  );
}

/** From a video, only video, audio and GIF make sense (not "first frame as a PDF"). */
function usable(targets: Target[], source?: Format): Target[] {
  if (source?.category !== "video") return targets;
  return targets.filter((t) => t.format.category === "video" || t.format.category === "audio" || t.format.ext === "gif");
}

function rank(s: Section, first?: Category): number {
  if (s === COMPRESS) return 99;
  if (s === first) return 0;
  return 1 + Object.keys(CATEGORY_LABELS).indexOf(s);
}
