import { useEffect, useRef, useState } from "react";
import { mergePdfs, splitPdf, type Info, type Result } from "./api";
import { Notice, Progress, useFileDrop, useFilePicker } from "./components";
import { Converter } from "./Converter";
import { formatBytes, isPdf, newId, sizeChange } from "./util";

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
  return { rejected, picker: useFilePicker(take, { multiple, accept: ".pdf,application/pdf" }), drop: useFileDrop(take) };
}

function Merge() {
  const [pdfs, setPdfs] = useState<{ id: string; file: File }[]>([]);
  const [dragging, setDragging] = useState<number | null>(null);
  const job = useJob();
  const working = job.state.kind === "working";
  const { rejected, picker, drop } = usePdfInput((files) => {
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

  return (
    <>
      {picker.input}
      {rejected.length > 0 && <Notice kind="error">Skipped, not a PDF: {rejected.join(", ")}</Notice>}
      {pdfs.length === 0 ? (
        <section className={"drop frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="Add PDFs to merge">
          <h2>Merge PDFs into one</h2>
          <div className="drop-actions">
            <button className="button primary" onClick={picker.open}>
              Select PDFs
            </button>
            <span className="muted">or drop them here. You can reorder them next.</span>
          </div>
        </section>
      ) : (
        <section className={"queue frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="PDFs to merge, in order">
          <ol className="rows">
            {pdfs.map(({ id, file }, i) => (
              <li
                key={id}
                className={"row" + (dragging === i ? " dragging" : "")}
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
                  <button
                    className="icon-button"
                    aria-label={`Remove ${file.name}`}
                    disabled={working}
                    onClick={() => {
                      setPdfs((cur) => cur.filter((p) => p.id !== id));
                      job.reset();
                    }}
                  >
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

function Split() {
  const [file, setFile] = useState<File | null>(null);
  const [pages, setPages] = useState("");
  const job = useJob();
  const working = job.state.kind === "working";
  const { rejected, picker, drop } = usePdfInput(([f]) => {
    setFile(f);
    job.reset();
  }, false);

  return (
    <>
      {picker.input}
      {rejected.length > 0 && <Notice kind="error">{rejected[0]} isn't a PDF.</Notice>}
      {!file ? (
        <section className={"drop frame" + (drop.over ? " over" : "")} {...drop.handlers} aria-label="Add a PDF">
          <h2>Keep only the pages you need</h2>
          <div className="drop-actions">
            <button className="button primary" onClick={picker.open}>
              Select a PDF
            </button>
            <span className="muted">or drop it here</span>
          </div>
        </section>
      ) : (
        <section className="queue frame" {...drop.handlers}>
          <div className="row">
            <div className="thumb" aria-hidden="true">
              <span className="code">pdf</span>
            </div>
            <div className="row-main">
              <span className="name">{file.name}</span>
              <span className="muted small">{formatBytes(file.size)}</span>
            </div>
            <div className="row-controls">
              <button className="button quiet" onClick={picker.open} disabled={working}>
                Choose another
              </button>
            </div>
          </div>
          <form
            className="split-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (pages.trim()) job.run((p, s) => splitPdf(file, pages, p, s));
            }}
          >
            <label className="field" htmlFor="split-pages">
              <span>Pages to keep</span>
              <input
                id="split-pages"
                placeholder="1-3, 5, 8-end"
                value={pages}
                onChange={(e) => {
                  setPages(e.target.value);
                  if (!working) job.reset();
                }}
              />
              <span className="muted small">Commas between pages, a dash for ranges, “end” for the last page.</span>
            </label>
            <button className="button primary" type="submit" disabled={!pages.trim() || working}>
              Extract pages
            </button>
          </form>
        </section>
      )}
      <JobResult job={job} before={file?.size} />
    </>
  );
}
