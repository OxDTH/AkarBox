import { useEffect, useMemo, useRef, useState } from "react";
import { getInfo, type Category, type Info } from "./api";
import { Notice } from "./components";
import { Converter } from "./Converter";
import { PdfTools, type PdfTool } from "./PdfTools";
import { Upscale } from "./Upscale";
import { useTheme, type Theme } from "./theme";
import { CATEGORY_LABELS } from "./util";

/** Views live in the URL hash so they can be bookmarked: #pdf-merge, #formats... */
type Route = { view: "convert"; section?: "formats" | "server" } | { view: "pdf"; tool: PdfTool } | { view: "upscale" };

function parse(hash: string): Route {
  const h = hash.replace(/^#/, "");
  if (h.startsWith("pdf")) {
    const tool = h.slice(4) as PdfTool;
    return { view: "pdf", tool: ["merge", "split", "compress", "images"].includes(tool) ? tool : "merge" };
  }
  if (h === "formats" || h === "server") return { view: "convert", section: h };
  if (h === "upscale") return { view: "upscale" };
  return { view: "convert" };
}

export default function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [route, setRoute] = useState<Route>(() => parse(location.hash));
  const [theme, nextTheme] = useTheme();

  useEffect(() => {
    getInfo().then(setInfo).catch((e: Error) => setError(e.message));
    const onHash = () => setRoute(parse(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Jump to a section on the converter page when its link is used.
  useEffect(() => {
    if (route.view === "convert" && route.section) document.getElementById(route.section)?.scrollIntoView();
  }, [route]);

  return (
    <>
    <MatrixBackground />
    <div className="page">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="header frame">
        <a className="brand" href="#">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          <span>AkarBox</span>
        </a>
        <nav aria-label="Main">
          <a href="#" aria-current={route.view === "convert" && !route.section ? "page" : undefined}>
            Converter
          </a>
          <a href="#pdf-merge" aria-current={route.view === "pdf" ? "page" : undefined}>
            PDF tools
          </a>
          {info?.upscaler && (
            <a href="#upscale" aria-current={route.view === "upscale" ? "page" : undefined}>
              Upscale
            </a>
          )}
          <a href="#formats" aria-current={route.view === "convert" && route.section === "formats" ? "page" : undefined}>
            Formats
          </a>
        </nav>
        <button className="icon-button" onClick={nextTheme} aria-label={`Colour theme: ${theme}. Change theme`} title={`Theme: ${theme}`}>
          <ThemeIcon theme={theme} />
        </button>
      </header>

      <main id="main" className="main">
        {error && <Notice kind="error">AkarBox can't reach its server ({error}). Check that the server is running, then reload.</Notice>}

        {route.view === "convert" && (
          <>
            <Converter info={info} withHero acceptPaste />
            <FormatsTable info={info} />
            <ServerFacts info={info} />
          </>
        )}
        {route.view === "upscale" && <Upscale info={info} />}
        {route.view === "pdf" && <PdfTools info={info} tool={route.tool} onTool={(t) => (location.hash = `pdf-${t}`)} />}
      </main>

      <footer className="footer muted small">
        <span>AkarBox {info ? `v${info.version}` : ""}</span>
        <span>Files are processed on this server and deleted after conversion.</span>
      </footer>
    </div>
    </>
  );
}

/**
 * A faint grid behind the page. Near the mouse pointer the lines get a little
 * brighter. It only shows in the gaps between panels, never behind text. On
 * touch screens, and for people who ask for reduced motion, it stays still.
 */
function MatrixBackground() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    const follow = matchMedia("(pointer: fine) and (prefers-reduced-motion: no-preference)");
    if (!el || !follow.matches) return;
    let frame = 0;
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.setProperty("--mx", `${e.clientX}px`);
        el.style.setProperty("--my", `${e.clientY}px`);
        el.classList.add("lit");
      });
    };
    const leave = () => el.classList.remove("lit");
    window.addEventListener("pointermove", move);
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
    };
  }, []);
  return <div ref={ref} className="matrix" aria-hidden="true" />;
}

const ROWS: { label: string; match: (ext: string, c: Category) => boolean }[] = [
  { label: "Images", match: (_, c) => c === "image" },
  { label: "Audio", match: (_, c) => c === "audio" },
  { label: "Video", match: (_, c) => c === "video" },
  { label: "PDF", match: (e) => e === "pdf" },
  { label: "Documents", match: (e, c) => c === "document" && e !== "pdf" },
  { label: `${CATEGORY_LABELS.spreadsheet} and slides`, match: (_, c) => c === "spreadsheet" || c === "presentation" },
  { label: "Ebooks", match: (_, c) => c === "ebook" },
  { label: "Archives", match: (_, c) => c === "archive" },
];

/** What this server can read and write, straight from /api/info. */
function FormatsTable({ info }: { info: Info | null }) {
  const rows = useMemo(() => {
    if (!info) return [];
    return ROWS.map((r) => ({
      label: r.label,
      reads: info.formats.filter((f) => info.inputs.includes(f.ext) && r.match(f.ext, f.category)),
      writes: info.formats.filter((f) => info.outputs.includes(f.ext) && r.match(f.ext, f.category)),
    })).filter((r) => r.reads.length || r.writes.length);
  }, [info]);

  return (
    <section id="formats" className="section" aria-labelledby="formats-title">
      <h2 id="formats-title">Formats on this server</h2>
      <p className="muted">
        AkarBox chains tools when one can't do the job alone, so a Markdown file can become a PNG by way of Word and PDF. The list depends on which tools are installed.
      </p>
      {!info ? (
        <p className="muted">Loading formats…</p>
      ) : (
        <div className="table-wrap">
          <table className="formats">
            <thead>
              <tr>
                <th scope="col">Type</th>
                <th scope="col">Converts from</th>
                <th scope="col">Converts to</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label}>
                  <th scope="row">{r.label}</th>
                  <td data-label="From">
                    <Codes list={r.reads.map((f) => f.ext)} />
                  </td>
                  <td data-label="To">
                    <Codes list={r.writes.map((f) => f.ext)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Codes({ list }: { list: string[] }) {
  if (!list.length) return <span className="muted">none</span>;
  return <span className="codes">{list.join("  ")}</span>;
}

/** Facts about this installation: real values only. */
function ServerFacts({ info }: { info: Info | null }) {
  if (!info) return null;
  return (
    <section id="server" className="section" aria-labelledby="server-title">
      <h2 id="server-title">This server</h2>
      <dl className="facts">
        <dt>Your files</dt>
        <dd>Uploads go to a temporary folder on this machine and are deleted when the conversion finishes. AkarBox sends no analytics or telemetry.</dd>
        <dt>Tools installed</dt>
        <dd className="codes">{info.converters.join("  ")}</dd>
        <dt>Video encoding</dt>
        <dd>{info.hardware_video ? `GPU (${info.hardware_video}), with CPU fallback` : "CPU. Set AKARBOX_HWACCEL to use a GPU."}</dd>
        <dt>Upscaling</dt>
        <dd>{info.upscaler === "realesrgan" ? "AI upscaling with Real-ESRGAN" : info.upscaler === "basic" ? "Basic (Lanczos and sharpening). Install Real-ESRGAN for AI upscaling." : "Not available: install ImageMagick."}</dd>
        <dt>PDF merge and page extraction</dt>
        <dd>{info.pdf_tools ? "Available" : "Not available: install qpdf on the server."}</dd>
      </dl>
    </section>
  );
}

function ThemeIcon({ theme }: { theme: Theme }) {
  if (theme === "light")
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="3" />
        <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M3 13l1.4-1.4M11.6 4.4L13 3" />
      </svg>
    );
  if (theme === "dark")
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M13.5 9.5A6 6 0 1 1 6.5 2.5a4.7 4.7 0 0 0 7 7z" />
      </svg>
    );
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 2v12" />
      <path d="M8 2a6 6 0 0 1 0 12z" className="fill" />
    </svg>
  );
}
