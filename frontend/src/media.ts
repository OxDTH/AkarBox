import { useEffect, useState } from "react";
import type { Format } from "./api";
import { formatDuration, previewKind } from "./util";

/**
 * Read what the browser can tell us about a file without uploading it:
 * a thumbnail for images, and pixel size or duration for images, audio and video.
 */
export function useMediaInfo(file: File, format?: Format) {
  const kind = previewKind(format);
  const [thumb, setThumb] = useState<string | null>(null);
  const [meta, setMeta] = useState<string | null>(null);

  useEffect(() => {
    if (!kind) return;
    const url = URL.createObjectURL(file);
    let el: HTMLImageElement | HTMLMediaElement;
    if (kind === "image") {
      const img = new Image();
      img.onload = () => {
        setThumb(url);
        setMeta(`${img.naturalWidth} × ${img.naturalHeight}`);
      };
      img.src = url;
      el = img;
    } else {
      const media = document.createElement(kind);
      media.preload = "metadata";
      media.onloadedmetadata = () => {
        const v = media as HTMLVideoElement;
        const size = kind === "video" && v.videoWidth ? `${v.videoWidth} × ${v.videoHeight} · ` : "";
        setMeta(size + formatDuration(media.duration));
      };
      media.src = url;
      el = media;
    }
    return () => {
      el.src = "";
      URL.revokeObjectURL(url);
      setThumb(null);
      setMeta(null);
    };
  }, [file, kind]);

  return { thumb, meta };
}
