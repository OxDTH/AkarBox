// Types mirror the JSON produced by the Rust server (crates/server/src/api.rs).

export type Category =
  | "image" | "audio" | "video" | "document" | "spreadsheet" | "presentation" | "ebook" | "archive";

export interface Format {
  ext: string;
  name: string;
  category: Category;
}

export interface PlannedStep {
  converter: string;
  from: string;
  to: string;
}

export interface Target {
  format: Format;
  plan: { steps: PlannedStep[]; cost: number };
}

export interface Info {
  version: string;
  converters: string[];
  formats: Format[];
  pdf_tools: boolean;
  /** Formats the server can convert from. */
  inputs: string[];
  /** Formats the server can produce. */
  outputs: string[];
  /** GPU video encoder in use, e.g. "nvenc". */
  hardware_video: string | null;
  /** Upscaling engine: "realesrgan" (AI), "basic" (ImageMagick) or null. */
  upscaler: "realesrgan" | "basic" | null;
  /** CPU architecture of the server, e.g. "x86_64" or "aarch64". */
  arch: string;
  /** True when running inside the AkarBox Docker image. */
  docker: boolean;
}

/**
 * One sentence about upscaling on this server. Real-ESRGAN only ships for
 * x86_64 (and natively for macOS), so on an ARM Docker image there is
 * nothing to install: say that instead of suggesting it.
 */
export function upscalerNote(info: Info): string {
  if (info.upscaler === "realesrgan") return "AI upscaling with Real-ESRGAN: detail is redrawn, not just stretched.";
  if (!info.upscaler) return "Upscaling isn't available: ImageMagick isn't installed on this server.";
  const arm = info.arch === "aarch64" || info.arch === "arm";
  if (info.docker && arm)
    return "Basic upscaling (a sharp Lanczos enlargement) is used here. AI upscaling with Real-ESRGAN runs on x86_64 servers and natively on macOS, but not in Docker on ARM (such as Apple Silicon).";
  if (info.docker)
    return "Basic upscaling (a sharp Lanczos enlargement) is used here. This Docker image was built without Real-ESRGAN; rebuild it with WITH_REALESRGAN=true for AI upscaling.";
  return "Basic upscaling: a sharp Lanczos enlargement. Install Real-ESRGAN on the server for AI upscaling that redraws detail.";
}

export type Compression = "light" | "balanced" | "strong";

/** Mirrors `Options` in crates/core/src/options.rs. Omitted fields = defaults. */
export interface Options {
  quality?: number;
  max_width?: number;
  max_height?: number;
  audio_bitrate_kbps?: number;
  video_height?: number;
  strip_audio?: boolean;
  dpi?: number;
  compression?: Compression;
  target_size_kb?: number;
}

export interface Detected {
  format: Format;
  targets: Target[];
}

export interface Result {
  blob: Blob;
  fileName: string;
  /** Read a response header, e.g. "X-Upscaled-Size". */
  header: (name: string) => string | null;
}

export function upscale(
  file: File,
  scale: 2 | 4,
  mode: "photo" | "art",
  target: string | null,
  options: Options,
  onUploadProgress: (f: number) => void,
  signal?: AbortSignal,
) {
  const form = new FormData();
  form.append("scale", String(scale));
  form.append("mode", mode);
  if (target) form.append("target", target);
  form.append("options", JSON.stringify(options));
  form.append("file", file);
  return upload("/api/upscale", form, onUploadProgress, signal);
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json() as Promise<T>;
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.error === "string") return body.error;
  } catch {
    /* not JSON */
  }
  return `${res.status} ${res.statusText}`;
}

export const getInfo = () => fetch("/api/info").then((r) => json<Info>(r));

export const getTargets = (ext: string) =>
  fetch(`/api/targets/${encodeURIComponent(ext)}`).then((r) => json<Target[]>(r));

/**
 * Ask the server what a file is. Only the first 4 KB are sent: the server
 * recognises formats from their first bytes ("magic numbers") and the name.
 */
export const detect = (file: File) =>
  fetch(`/api/detect?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    body: file.slice(0, 4096),
  }).then((r) => json<Detected>(r));

export function convert(
  file: File,
  target: string,
  options: Options,
  onUploadProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Result> {
  const form = new FormData();
  form.append("target", target); // small fields first, so the server has them early
  form.append("options", JSON.stringify(options));
  form.append("file", file);
  return upload("/api/convert", form, onUploadProgress, signal);
}

export function mergePdfs(files: File[], onUploadProgress: (f: number) => void, signal?: AbortSignal) {
  const form = new FormData();
  for (const f of files) form.append("file", f);
  return upload("/api/pdf/merge", form, onUploadProgress, signal);
}

export function splitPdf(file: File, pages: string, onUploadProgress: (f: number) => void, signal?: AbortSignal) {
  const form = new FormData();
  form.append("pages", pages);
  form.append("file", file);
  return upload("/api/pdf/split", form, onUploadProgress, signal);
}

/**
 * POST a form and get a file back.
 * Uses XMLHttpRequest (not fetch) because only XHR reports upload progress.
 */
function upload(
  url: string,
  form: FormData,
  onUploadProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.responseType = "blob";
    xhr.upload.onprogress = (e) => e.lengthComputable && onUploadProgress(e.loaded / e.total);
    xhr.upload.onload = () => onUploadProgress(1);
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.onabort = () => reject(new DOMException("Cancelled", "AbortError"));
    xhr.onload = async () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const disposition = xhr.getResponseHeader("Content-Disposition") ?? "";
        const match = /filename="([^"]+)"/.exec(disposition);
        resolve({ blob: xhr.response as Blob, fileName: match?.[1] ?? "download", header: (n) => xhr.getResponseHeader(n) });
      } else {
        const res = new Response(xhr.response as Blob, { status: xhr.status, statusText: xhr.statusText });
        reject(new Error(await errorMessage(res)));
      }
    };
    signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(form);
  });
}
