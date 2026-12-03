import { useEffect, useRef, useState } from "react";
import { mergePdfs, splitPdf, type Info, type Result } from "./api";
import { DropBox, Notice, Progress, useFileDrop, useFilePicker } from "./components";
import { Converter } from "./Converter";
import { formatBytes, isPdf, newId, runLimited, saveBlob, sizeChange, zipBlobs } from "./util";

export type PdfTool = "merge" | "split" | "compress" | "images";

const TOOLS: { id: PdfTool; label: string; needsQpdf?: boolean }[] = [
  { id: "merge", label: "Merge", needsQpdf: true },
  { id: "split", label: "Extract pages", needsQpdf: true },
  { id: "compress", label: "Compress" },
  { id: "images", label: "To images" },
];

/** Merge, extract pages, compress, and turn pages into images. */
export function PdfTools({ info, tool, onTool }: { info: Info | null; tool: PdfTool; onTool: (t: PdfTool) => void }) {
  const tools = TOOLS.filter((t) => !t.needsQpdf || info?.pdf_tools);
  const active = tools.some((t) => t.id === tool) ? tool : tools[0]?.id;

  return (
    <div className="stack">
      <div className="page-head">
        <h1>PDF tools</h1>
        <div className="tabs" role="tablist" aria-label="PDF tools">
          {tools.map((t) => (
            <button key={t.id} role="tab" aria-selected={active === t.id} onClick={() => onTool(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      {!info?.pdf_tools && info && <Notice kind="info">Merging and extracting pages need qpdf, which isn't installed on this server.</Notice>}

      {active === "merge" && <Merge />}
      {active === "split" && <Split />}
      {active === "compress" && (
        <Converter
          key="compress"
          info={info}
          preset={{ accept: ".pdf", target: "same", lockTarget: true, title: "Compress PDFs", hint: "Images inside are recompressed; text stays selectable. Open a file's settings to set a size limit." }}
        />
      )}
      {active === "images" && (
        <Converter
          key="images"
          info={info}
          preset={{ accept: ".pdf", target: "png", title: "Turn PDF pages into images", hint: "Every page becomes one image. Several pages arrive as a ZIP." }}
        />
      )}
    </div>
  );
}

/** Upload, wait, then show the result or an error. */
function useJob() {
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "working"; upload: number } | { kind: "done"; url: string; fileName: string; size: number } | { kind: "error"; message: string }
  >({ kind: "idle" });
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => {
    if (state.kind === "done") URL.revokeObjectURL(state.url);
  }, [state]);

  async function run(job: (progress: (f: number) => void, signal: AbortSignal) => Promise<Result>) {
    const controller = new AbortController();
    abort.current = controller;
    setState({ kind: "working", upload: 0 });
    try {
      const { blob, fileName } = await job((upload) => setState({ kind: "working", upload }), controller.signal);
      setState({ kind: "done", url: URL.createObjectURL(blob), fileName, size: blob.size });
    } catch (e) {
      setState((e as Error).name === "AbortError" ? { kind: "idle" } : { kind: "error", message: (e as Error).message });
    }
  }
  return { state, run, reset: () => setState({ kind: "idle" }), cancel: () => abort.current?.abort() };
}

function JobResult({ job, before }: { job: ReturnType<typeof useJob>; before?: number }) {
  const s = job.state;
  if (s.kind === "working")
    return (
      <div className="queue-actions">
        <Progress upload={s.upload} />
        <button className="button" onClick={job.cancel}>
          Cancel
        </button>
      </div>
    );
  if (s.kind === "error") return <Notice kind="error">{s.message}</Notice>;
  if (s.kind === "done")
    return (
      <div className="result frame">
        <div className="row-main">
          <span className="name">{s.fileName}</span>
          <span className="muted small">{before !== undefined ? sizeChange(before, s.size) : formatBytes(s.size)}</span>
        </div>
        <a className="button primary" href={s.url} download={s.fileName}>
          Download
        </a>
      </div>
    );
  return null;
}

function usePdfInput(onPdfs: (files: File[]) => void, multiple: boolean) {
  const [rejected, setRejected] = useState<string[]>([]);
  const take = (files: File[]) => {
    setRejected(files.filter((f) => !isPdf(f)).map((f) => f.name));
    const pdfs = files.filter(isPdf);
    if (pdfs.length) onPdfs(multiple ? pdfs : pdfs.slice(0, 1));
  };
  return { rejected, take, picker: useFilePicker(take, { multiple, accept: ".pdf,application/pdf" }), drop: useFileDrop(take) };
}

function Merge() {
  const [pdfs, setPdfs] = useState<{ id: string; file: File }[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dragging, setDragging] = useState<number | null>(null);
  const job = useJob();
  const working = job.state.kind === "working";
  const { rejected, take, picker, drop } = usePdfInput((files) => {
    setPdfs((cur) => [...cur, ...files.map((file) => ({ id: newId(), file }))]);
    job.reset();
  }, true);

  function move(from: number, to: number) {
    if (to < 0 || to >= pdfs.length || from === to) return;
    setPdfs((cur) => {
      const next = [...cur];
      const [x] = next.splice(from, 1);
      next.splice(to, 0, x);
      return next;
    });
    job.reset();
  }

  function removeMany(ids: Set<string>) {
    setPdfs((cur) => cur.filter((p) => !ids.has(p.id)));
    setSelected((sel) => new Set([...sel].filter((id) => !ids.has(id))));
    job.reset();
  }

  return (
    <>
      {picker.input}
      {rejected.length > 0 && <Notice kind="error">Skipped, not a PDF: {rejected.join(", ")}</Notice>}
      {pdfs.length === 0 ? (
        <DropBox title="Merge PDFs into one" hint="Select two or more. You can put them in order next." button="Select PDFs" accept=".pdf,application/pdf" onFiles={take} />
      ) : (
        <section className={"queue frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="PDFs to merge, in order">
          {pdfs.length > 1 && (
            <SelectionBar
              total={pdfs.length}
              ticked={selected.size}
              busy={working}
              onAll={(on) => setSelected(on ? new Set(pdfs.map((p) => p.id)) : new Set())}
            >
              {selected.size > 0 && (
                <button className="button small quiet" onClick={() => removeMany(selected)} disabled={working}>
                  Remove selected
                </button>
              )}
              <button className="button small quiet" onClick={() => removeMany(new Set(pdfs.map((p) => p.id)))} disabled={working}>
                Clear all
              </button>
            </SelectionBar>
          )}
          <ol className="rows">
            {pdfs.map(({ id, file }, i) => (
              <li
                key={id}
                className={"row" + (pdfs.length > 1 ? " checkable" : "") + (selected.has(id) ? " selected" : "") + (dragging === i ? " dragging" : "")}
                draggable={!working}
                onDragStart={() => setDragging(i)}
                onDragOver={(e) => {
                  if (dragging === null) return;
                  e.preventDefault();
                  if (dragging !== i) {
                    move(dragging, i);
                    setDragging(i);
                  }
                }}
                onDragEnd={() => setDragging(null)}
              >
                {pdfs.length > 1 && <RowCheck label={file.name} checked={selected.has(id)} onToggle={() => setSelected(toggled(selected, id))} />}
                <div className="thumb" aria-hidden="true">
                  <span className="code">{i + 1}</span>
                </div>
                <div className="row-main">
                  <span className="name">{file.name}</span>
                  <span className="muted small">{formatBytes(file.size)}</span>
                </div>
                <div className="row-controls">
                  <button className="icon-button" aria-label={`Move ${file.name} up`} disabled={working || i === 0} onClick={() => move(i, i - 1)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 10l4-4 4 4" />
                    </svg>
                  </button>
                  <button className="icon-button" aria-label={`Move ${file.name} down`} disabled={working || i === pdfs.length - 1} onClick={() => move(i, i + 1)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 6l4 4 4-4" />
                    </svg>
                  </button>
                  <button className="icon-button" aria-label={`Remove ${file.name}`} disabled={working} onClick={() => removeMany(new Set([id]))}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3 3l10 10M13 3L3 13" />
                    </svg>
                  </button>
                </div>
              </li>
            ))}
          </ol>
          <div className="queue-actions">
            <button className="button" onClick={picker.open} disabled={working}>
              Add more PDFs
            </button>
            <span className="spacer" />
            <button className="button primary" disabled={pdfs.length < 2 || working} onClick={() => job.run((p, s) => mergePdfs(pdfs.map((x) => x.file), p, s))}>
              {pdfs.length < 2 ? "Add a second PDF" : `Merge ${pdfs.length} PDFs`}
            </button>
          </div>
          <p className="muted small hint-right">Drag the rows or use the arrows to set the order.</p>
        </section>
      )}
      <JobResult job={job} />
    </>
  );
}

interface SplitItem {
  id: string;
  file: File;
  status: "ready" | "working" | "done" | "error";
  upload: number;
  result?: { blob: Blob; url: string; fileName: string };
  error?: string;
}

/** Keep the same pages from one or several PDFs. */
function Split() {
  const [items, setItems] = useState<SplitItem[]>([]);
  const [pages, setPages] = useState("");
  const [zipping, setZipping] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const update = (id: string, patch: Partial<SplitItem>) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  const { rejected, take, picker, drop } = usePdfInput((files) => {
    setItems((cur) => [...cur, ...files.map((file) => ({ id: newId(), file, status: "ready" as const, upload: 0 }))]);
  }, true);

  // Free download memory when the page goes away.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => () => itemsRef.current.forEach((it) => it.result && URL.revokeObjectURL(it.result.url)), []);

  /** A new page range makes earlier results stale. */
  function resetResults() {
    setItems((list) =>
      list.map((it) => {
        if (it.result) URL.revokeObjectURL(it.result.url);
        return it.status === "working" ? it : { ...it, status: "ready", result: undefined, error: undefined };
      }),
    );
  }

  function remove(id: string) {
    const it = items.find((x) => x.id === id);
    if (it?.result) URL.revokeObjectURL(it.result.url);
    setItems((list) => list.filter((x) => x.id !== id));
  }

  async function run() {
    const controller = new AbortController();
    abort.current = controller;
    const todo = items.filter((it) => it.status !== "done");
    await runLimited(todo, 2, async (it) => {
      if (controller.signal.aborted) return;
      update(it.id, { status: "working", upload: 0, error: undefined });
      try {
        const { blob, fileName } = await splitPdf(it.file, pages, (upload) => update(it.id, { upload }), controller.signal);
        update(it.id, { status: "done", result: { blob, fileName, url: URL.createObjectURL(blob) } });
      } catch (e) {
        update(it.id, (e as Error).name === "AbortError" ? { status: "ready" } : { status: "error", error: (e as Error).message });
      }
    });
  }

  async function downloadAll() {
    setZipping(true);
    try {
      const done = items.filter((it) => it.result).map((it) => ({ name: it.result!.fileName, blob: it.result!.blob }));
      saveBlob(await zipBlobs(done), "akarbox-pages.zip");
    } finally {
      setZipping(false);
    }
  }

  const working = items.some((it) => it.status === "working");
  const done = items.filter((it) => it.status === "done").length;
  const todo = items.filter((it) => it.status !== "done").length;

  return (
    <>
      {picker.input}
      {rejected.length > 0 && <Notice kind="error">Skipped, not a PDF: {rejected.join(", ")}</Notice>}
      {items.length === 0 ? (
        <DropBox
          title="Keep only the pages you need"
          hint="Select one or more PDFs, then type the pages to keep from each."
          button="Select PDFs"
          accept=".pdf,application/pdf"
          onFiles={take}
        />
      ) : (
        <section className={"queue frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="PDFs to take pages from">
          <ul className="rows">
            {items.map((it) => (
              <li key={it.id} className={"row" + (it.status === "done" ? " done" : "")}>
                <div className="thumb" aria-hidden="true">
                  <span className="code">pdf</span>
                </div>
                <div className="row-main">
                  <span className="name">{it.file.name}</span>
                  <span className="muted small">{it.result ? sizeChange(it.file.size, it.result.blob.size) : formatBytes(it.file.size)}</span>
                  {it.status === "error" && it.error && <span className="error-text small">{it.error}</span>}
                </div>
                <div className="row-controls">
                  {it.status === "working" && <Progress upload={it.upload} label={false} />}
                  {it.result && (
                    <a className="button primary" href={it.result.url} download={it.result.fileName}>
                      Download
                    </a>
                  )}
                  <button className="icon-button" aria-label={`Remove ${it.file.name}`} disabled={it.status === "working"} onClick={() => remove(it.id)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3 3l10 10M13 3L3 13" />
                    </svg>
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <form
            className="split-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (pages.trim()) run();
            }}
          >
            <label className="field" htmlFor="split-pages">
              <span>Pages to keep{items.length > 1 ? " from each PDF" : ""}</span>
              <input
                id="split-pages"
                placeholder="1-3, 5, 8-end"
                value={pages}
                onChange={(e) => {
                  setPages(e.target.value);
                  if (!working) resetResults();
                }}
              />
              <span className="muted small">Commas between pages, a dash for ranges, “end” for the last page.</span>
            </label>
            <button className="button primary" type="submit" disabled={!pages.trim() || working || todo === 0}>
              {items.length > 1 ? `Extract from ${todo} PDFs` : "Extract pages"}
            </button>
          </form>
          <div className="queue-actions">
            <button className="button" onClick={picker.open} disabled={working}>
              Add more PDFs
            </button>
            <span className="spacer" />
            {working && (
              <button className="button" onClick={() => abort.current?.abort()}>
                Cancel
              </button>
            )}
            {!working && (
              <button className="button quiet" onClick={() => setItems([])}>
                Clear all
              </button>
            )}
            {done > 1 && (
              <button className="button" onClick={downloadAll} disabled={zipping}>
                {zipping ? "Zipping" : "Download all as ZIP"}
              </button>
            )}
          </div>
        </section>
      )}
    </>
  );
}

function toggled(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function RowCheck({ label, checked, onToggle }: { label: string; checked: boolean; onToggle: () => void }) {
  return (
    <label className="row-check">
      <input type="checkbox" checked={checked} onChange={onToggle} />
      <span className="sr-only">Select {label}</span>
    </label>
  );
}

/** "Select all" checkbox, a count, and whatever actions the page adds. */
function SelectionBar({ total, ticked, busy, onAll, children }: { total: number; ticked: number; busy: boolean; onAll: (on: boolean) => void; children: React.ReactNode }) {
  const ref = useRef<HTMLInputElement>(null);
  const all = ticked === total;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = ticked > 0 && !all;
  }, [ticked, all]);
  return (
    <div className="bulk-bar" role="toolbar" aria-label="Selected PDFs">
      <label className="row-check">
        <input ref={ref} type="checkbox" checked={all} onChange={() => onAll(!all)} disabled={busy} />
        <span className="sr-only">Select all PDFs</span>
      </label>
      <span className="bulk-count">{ticked ? `${ticked} of ${total} selected` : `${total} PDFs`}</span>
      <span className="spacer" />
      {children}
    </div>
  );
}
