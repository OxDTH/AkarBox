import { useMemo, useState } from "react";
import type { Category, Format, Target } from "./api";
import { Modal } from "./components";
import { CATEGORY_LABELS } from "./util";

const COMPRESS = "compress";
type Section = Category | typeof COMPRESS;

/**
 * "Convert to…" picker: categories on the left, formats on the right, and a
 * search box that looks across every category.
 */
export function FormatPicker({
  open,
  onClose,
  source,
  targets,
  current,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  source?: Format;
  targets: Target[];
  current: string | null;
  onPick: (ext: string) => void;
}) {
  const [query, setQuery] = useState("");
  const sections = useMemo(() => {
    const map = new Map<Section, Target[]>();
    for (const t of usable(targets, source)) {
      const key: Section = t.format.ext === source?.ext ? COMPRESS : t.format.category;
      map.set(key, [...(map.get(key) ?? []), t]);
    }
    // Same category as the input first, then the rest; "compress" last.
    return [...map.entries()].sort(([a], [b]) => rank(a, source) - rank(b, source));
  }, [targets, source]);

  const currentSection = sections.find(([, list]) => list.some((t) => t.format.ext === current))?.[0];
  const [active, setActive] = useState<Section | undefined>(undefined);
  const shown = active ?? currentSection ?? sections[0]?.[0];

  const q = query.trim().toLowerCase();
  const list = q
    ? usable(targets, source).filter((t) => t.format.ext.includes(q) || t.format.name.toLowerCase().includes(q))
    : (sections.find(([s]) => s === shown)?.[1] ?? []);

  const pick = (ext: string) => {
    onPick(ext);
    setQuery("");
    onClose();
  };

  return (
    <Modal open={open} onClose={onClose} title={source ? `Convert ${source.ext.toUpperCase()} to` : "Convert to"} wide>
      <label className="search" htmlFor="format-search">
        <span className="sr-only">Search formats</span>
        <input id="format-search" autoFocus placeholder="Search formats" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="picker">
        {!q && (
          <nav className="picker-nav" aria-label="Format types">
            {sections.map(([s]) => (
              <button key={s} aria-current={s === shown} onClick={() => setActive(s)}>
                {s === COMPRESS ? "Make smaller" : CATEGORY_LABELS[s]}
              </button>
            ))}
          </nav>
        )}
        <div className="picker-grid">
          {list.length === 0 && <p className="muted">No format matches “{query}”.</p>}
          {list.map((t) => {
            const same = t.format.ext === source?.ext;
            return (
              <button key={t.format.ext} className="format" aria-pressed={t.format.ext === current} onClick={() => pick(t.format.ext)} title={t.format.name}>
                <span className="code">{t.format.ext}</span>
                <span className="muted small">{same ? "Same format, smaller" : t.format.name}</span>
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

/** From a video, only video, audio and GIF make sense (not "first frame as a PDF"). */
function usable(targets: Target[], source?: Format): Target[] {
  if (source?.category !== "video") return targets;
  return targets.filter((t) => t.format.category === "video" || t.format.category === "audio" || t.format.ext === "gif");
}

function rank(s: Section, source?: Format): number {
  if (s === COMPRESS) return 9;
  if (source && s === source.category) return 0;
  return 1 + Object.keys(CATEGORY_LABELS).indexOf(s);
}
