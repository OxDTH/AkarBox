import { useEffect, useRef, useState } from "react";
import { detect, upscale, type Format, type Info } from "./api";
import { DropBox, Notice, Progress, usePasteFiles } from "./components";
import { useMediaInfo } from "./media";
import { formatBytes, isUnsupportedError, sizeChange, unsupportedText } from "./util";

type Mode = "photo" | "art";
type Job =
  | { kind: "idle" }
  | { kind: "working"; upload: number }
  | { kind: "done"; url: string; fileName: string; size: number; before: string | null; after: string | null }
  | { kind: "error"; message: string };

const OUTPUTS = [
  { value: "", label: "Same as the original" },
  { value: "png", label: "PNG, lossless" },
  { value: "jpg", label: "JPG" },
  { value: "webp", label: "WebP" },
];

/** Make an image 2x or 4x bigger, with photo or illustration tuning. */
export function Upscale({ info }: { info: Info | null }) {
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<Format | undefined>();
  const [notImage, setNotImage] = useState<string | null>(null);
  const [scale, setScale] = useState<2 | 4>(2);
  const [mode, setMode] = useState<Mode>("photo");
  const [target, setTarget] = useState("");
  const [quality, setQuality] = useState<number | undefined>();
  const [job, setJob] = useState<Job>({ kind: "idle" });
  const abort = useRef<AbortController | null>(null);
  const { thumb, meta } = useMediaInfo(file ?? new File([], "none"), file ? format : undefined);

  useEffect(() => () => {
    if (job.kind === "done") URL.revokeObjectURL(job.url);
  }, [job]);

  // Any change to the settings makes an earlier result stale.
  useEffect(() => setJob((j) => (j.kind === "working" ? j : { kind: "idle" })), [file, scale, mode, target, quality]);

  async function pick(files: File[]) {
    const f = files[0];
    setNotImage(null);
    try {
      const { format } = await detect(f);
      if (format.category !== "image") return setNotImage(`${f.name} is ${format.name.toLowerCase()}, not an image.`);
      setFile(f);
      setFormat(format);
    } catch (e) {
      const message = (e as Error).message;
      setNotImage(isUnsupportedError(message) ? `Not supported. ${unsupportedText(f.name)}` : message);
    }
  }

  // Paste a screenshot or a copied image straight onto this page.
  usePasteFiles((files) => pick(files), { enabled: job.kind !== "working", imagesOnly: true });

  async function run() {
    if (!file) return;
    const controller = new AbortController();
    abort.current = controller;
    setJob({ kind: "working", upload: 0 });
    try {
      const lossy = target === "jpg" || target === "webp" || (!target && (format?.ext === "jpg" || format?.ext === "webp"));
      const r = await upscale(file, scale, mode, target || null, lossy && quality ? { quality } : {}, (upload) => setJob({ kind: "working", upload }), controller.signal);
      setJob({
        kind: "done",
        url: URL.createObjectURL(r.blob),
        fileName: r.fileName,
        size: r.blob.size,
        before: r.header("X-Original-Size"),
        after: r.header("X-Upscaled-Size"),
      });
    } catch (e) {
      setJob((e as Error).name === "AbortError" ? { kind: "idle" } : { kind: "error", message: (e as Error).message });
    }
  }

  const working = job.kind === "working";
  const lossyOut = target === "jpg" || target === "webp" || (!target && (format?.ext === "jpg" || format?.ext === "webp"));

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Upscale an image</h1>
      </div>
      {info && (
        <Notice kind="info">
          {info.upscaler === "realesrgan"
            ? "AI upscaling with Real-ESRGAN: detail is redrawn, not just stretched."
            : "Basic upscaling: a sharp Lanczos enlargement. Install Real-ESRGAN on the server for AI upscaling that redraws detail."}
        </Notice>
      )}
      {notImage && <Notice kind="error">{notImage}</Notice>}

      {!file ? (
        <DropBox
          title="Select an image to upscale"
          hint="Or drop it here, or paste with Ctrl+V / ⌘V. The result can be up to 8192 px on each side."
          button="Select an image"
          multiple={false}
          accept="image/*,.heic,.heif,.cr2,.cr3,.nef,.arw,.dng,.raf,.rw2,.orf"
          onFiles={pick}
        />
      ) : (
        <section className="queue frame" aria-label="Upscale settings">
          <div className="row">
            <div className="thumb" aria-hidden="true">
              {thumb ? <img src={thumb} alt="" width={44} height={44} /> : <span className="code">{format?.ext}</span>}
            </div>
            <div className="row-main">
              <span className="name">{file.name}</span>
              <span className="muted small">{[formatBytes(file.size), meta && `${meta} px`].filter(Boolean).join(" · ")}</span>
            </div>
            <div className="row-controls">
              <button className="button quiet" onClick={() => setFile(null)} disabled={working}>
                Choose another
              </button>
            </div>
          </div>

          <div className="upscale-controls">
            <fieldset className="field">
              <legend>Scale</legend>
              <div className="segmented">
                {([2, 4] as const).map((s) => (
                  <button key={s} type="button" aria-pressed={scale === s} onClick={() => setScale(s)} disabled={working}>
                    {s}x
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset className="field">
              <legend>Image type</legend>
              <div className="segmented">
                <button type="button" aria-pressed={mode === "photo"} onClick={() => setMode("photo")} disabled={working}>
                  Photo
                </button>
                <button type="button" aria-pressed={mode === "art"} onClick={() => setMode("art")} disabled={working}>
                  Illustration or logo
                </button>
              </div>
            </fieldset>
            <label className="field" htmlFor="up-format">
              <span>Save as</span>
              <select id="up-format" value={target} onChange={(e) => setTarget(e.target.value)} disabled={working}>
                {OUTPUTS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.value === "" && format ? `Same as the original (${["png", "jpg", "webp"].includes(format.ext) ? format.ext.toUpperCase() : "PNG"})` : o.label}
                  </option>
                ))}
              </select>
            </label>
            {lossyOut && (
              <label className="field" htmlFor="up-quality">
                <span>
                  Quality <span className="muted">{quality ?? "auto"}</span>
                </span>
                <input id="up-quality" type="range" min={40} max={100} value={quality ?? 90} onChange={(e) => setQuality(Number(e.target.value))} disabled={working} />
              </label>
            )}
          </div>

          <div className="queue-actions">
            <span className="spacer" />
            {working ? (
              <>
                <Progress upload={job.upload} />
                <button className="button" onClick={() => abort.current?.abort()}>
                  Cancel
                </button>
              </>
            ) : (
              <button className="button primary" onClick={run}>
                Upscale {scale}x
              </button>
            )}
          </div>
        </section>
      )}

      {job.kind === "error" && <Notice kind="error">{job.message}</Notice>}
      {job.kind === "done" && file && (
        <section className="result frame upscale-result">
          <img src={job.url} alt={`Upscaled ${file.name}`} />
          <div className="row-main">
            <span className="name">{job.fileName}</span>
            <span className="muted small">
              {job.before && job.after ? `${job.before.replace("x", " × ")} → ${job.after.replace("x", " × ")} px · ` : ""}
              {sizeChange(file.size, job.size)}
            </span>
          </div>
          <a className="button primary" href={job.url} download={job.fileName}>
            Download
          </a>
        </section>
      )}
    </div>
  );
}
