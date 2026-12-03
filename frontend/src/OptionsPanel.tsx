import type { Compression, Format, Options, Target } from "./api";

/** Which settings make sense for a conversion. */
export interface OptionGroups {
  image: boolean;
  audio: boolean;
  video: boolean;
  pdfRender: boolean;
  compression: boolean;
  targetSize: boolean;
}

export const NO_OPTIONS: OptionGroups = { image: false, audio: false, video: false, pdfRender: false, compression: false, targetSize: false };

export const hasOptions = (g: OptionGroups) => Object.values(g).some(Boolean);

/** Settings that apply to at least one of several conversions. */
export function mergeGroups(list: OptionGroups[]): OptionGroups {
  return list.reduce(
    (acc, g) => ({
      image: acc.image || g.image,
      audio: acc.audio || g.audio,
      video: acc.video || g.video,
      pdfRender: acc.pdfRender || g.pdfRender,
      compression: acc.compression || g.compression,
      targetSize: acc.targetSize || g.targetSize,
    }),
    NO_OPTIONS,
  );
}

/** Work out the groups for one `source -> target` conversion. */
export function groupsFor(source: Format | undefined, target: Target | undefined): OptionGroups {
  if (!source || !target) return NO_OPTIONS;
  const to = target.format;
  const same = source.ext === to.ext;
  const rasterOut = to.category === "image" && to.ext !== "svg";
  const last = target.plan.steps[target.plan.steps.length - 1];
  const viaImageMagick = last?.converter === "imagemagick";
  return {
    image: rasterOut && viaImageMagick && to.ext !== "ico",
    audio: to.category === "audio" || (to.category === "video" && to.ext !== "gif"),
    video: to.category === "video",
    pdfRender: source.ext === "pdf" && rasterOut,
    compression: same || (to.category === "video" && to.ext !== "avi") || (to.category === "audio" && !["wav", "flac"].includes(to.ext)),
    targetSize: (rasterOut && viaImageMagick && to.ext !== "ico") || (same && to.ext === "pdf"),
  };
}

const SIZE_PRESETS = [50, 100, 200, 500, 1000, 2000];

/** The form fields for the groups that apply. Every field has a visible label. */
export function OptionsFields({ id, groups, options, onChange }: { id: string; groups: OptionGroups; options: Options; onChange: (o: Options) => void }) {
  const set = (patch: Partial<Options>) => onChange({ ...options, ...patch });
  const num = (v: string) => (v === "" ? undefined : Number(v));
  const f = (name: string) => `${id}-${name}`;

  return (
    <div className="fields">
      {groups.targetSize && (
        <fieldset className="field wide">
          <legend>Maximum file size</legend>
          <div className="segmented">
            <button type="button" aria-pressed={options.target_size_kb === undefined} onClick={() => set({ target_size_kb: undefined })}>
              No limit
            </button>
            {SIZE_PRESETS.map((kb) => (
              <button type="button" key={kb} aria-pressed={options.target_size_kb === kb} onClick={() => set({ target_size_kb: kb })}>
                {kb >= 1000 ? `${kb / 1000} MB` : `${kb} KB`}
              </button>
            ))}
          </div>
          <label className="inline" htmlFor={f("kb")}>
            <span className="muted small">or exactly</span>
            <input
              id={f("kb")}
              type="number"
              min={1}
              inputMode="numeric"
              placeholder="KB"
              value={options.target_size_kb !== undefined && !SIZE_PRESETS.includes(options.target_size_kb) ? options.target_size_kb : ""}
              onChange={(e) => set({ target_size_kb: num(e.target.value) })}
            />
            <span className="muted small">KB</span>
          </label>
        </fieldset>
      )}
      {groups.compression && (
        <label className="field" htmlFor={f("compression")}>
          <span>Compression</span>
          <select id={f("compression")} value={options.compression ?? ""} onChange={(e) => set({ compression: (e.target.value || undefined) as Compression | undefined })}>
            <option value="">Default</option>
            <option value="light">Light, best quality</option>
            <option value="balanced">Balanced</option>
            <option value="strong">Strong, smallest file</option>
          </select>
        </label>
      )}
      {groups.image && (
        <>
          <label className="field" htmlFor={f("quality")}>
            <span>
              Quality <span className="muted">{options.quality ?? "auto"}</span>
            </span>
            <input id={f("quality")} type="range" min={1} max={100} value={options.quality ?? 90} onChange={(e) => set({ quality: Number(e.target.value) })} />
          </label>
          <label className="field" htmlFor={f("w")}>
            <span>Max width, px</span>
            <input id={f("w")} type="number" min={1} placeholder="Original" value={options.max_width ?? ""} onChange={(e) => set({ max_width: num(e.target.value) })} />
          </label>
          <label className="field" htmlFor={f("h")}>
            <span>Max height, px</span>
            <input id={f("h")} type="number" min={1} placeholder="Original" value={options.max_height ?? ""} onChange={(e) => set({ max_height: num(e.target.value) })} />
          </label>
        </>
      )}
      {groups.pdfRender && (
        <label className="field" htmlFor={f("dpi")}>
          <span>Page resolution</span>
          <select id={f("dpi")} value={options.dpi ?? ""} onChange={(e) => set({ dpi: num(e.target.value) })}>
            <option value="">150 DPI</option>
            <option value="72">72 DPI, screen</option>
            <option value="100">100 DPI</option>
            <option value="200">200 DPI</option>
            <option value="300">300 DPI, print</option>
          </select>
        </label>
      )}
      {groups.video && (
        <>
          <label className="field" htmlFor={f("res")}>
            <span>Resolution</span>
            <select id={f("res")} value={options.video_height ?? ""} onChange={(e) => set({ video_height: num(e.target.value) })}>
              <option value="">Original</option>
              {[2160, 1440, 1080, 720, 480, 360].map((h) => (
                <option key={h} value={h}>
                  {h}p
                </option>
              ))}
            </select>
          </label>
          <label className="field check" htmlFor={f("mute")}>
            <input id={f("mute")} type="checkbox" checked={options.strip_audio ?? false} onChange={(e) => set({ strip_audio: e.target.checked || undefined })} />
            <span>Remove audio</span>
          </label>
        </>
      )}
      {groups.audio && (
        <label className="field" htmlFor={f("kbps")}>
          <span>Audio bitrate</span>
          <select id={f("kbps")} value={options.audio_bitrate_kbps ?? ""} onChange={(e) => set({ audio_bitrate_kbps: num(e.target.value) })}>
            <option value="">Default</option>
            {[64, 96, 128, 192, 256, 320].map((k) => (
              <option key={k} value={k}>
                {k} kbps
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
