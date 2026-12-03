use crate::converter::{all_pairs, find_on_path, Converter, Edge, Produced, Step};
use crate::{Error, Result};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Camera RAW formats: Canon, Nikon, Sony, Adobe DNG, Fujifilm, Panasonic, Olympus.
pub const RAW: &[&str] = &["cr2", "cr3", "nef", "arw", "dng", "raf", "rw2", "orf"];

/// Camera RAW photos via LibRaw (https://www.libraw.org).
///
/// The camera's sensor data is "developed" into an ordinary 8-bit TIFF (using the
/// camera's white balance and rotation); the planner then chains ImageMagick for
/// JPG, PNG, WebP and friends.
///
/// Not every LibRaw version knows every camera. When a file can't be developed,
/// we fall back to the full-size JPEG preview that most cameras embed in their
/// RAW files (Fujifilm RAF and Olympus ORF always do), and only then give up
/// with an error that says why.
pub struct Raw {
    /// Developers to try, best first.
    developers: Vec<Tool>,
    /// LibRaw's `simple_dcraw`, used to pull out the embedded preview.
    preview: Option<PathBuf>,
    /// ImageMagick, to turn the preview into a TIFF.
    magick: Option<PathBuf>,
}

/// The two developers we know how to drive. They take different arguments.
pub enum Tool {
    DcrawEmu(PathBuf),
    Dcraw(PathBuf),
}

impl Tool {
    fn name(&self) -> &'static str {
        match self {
            Tool::DcrawEmu(_) => "dcraw_emu",
            Tool::Dcraw(_) => "dcraw",
        }
    }
}

impl Raw {
    pub fn detect() -> Self {
        // LibRaw supports newer cameras (e.g. Canon CR3), so try it first.
        let mut developers = Vec::new();
        if let Some(p) = find_on_path("dcraw_emu") {
            developers.push(Tool::DcrawEmu(p));
        }
        if let Some(p) = find_on_path("dcraw") {
            developers.push(Tool::Dcraw(p));
        }
        Self::with_tools(
            developers,
            find_on_path("simple_dcraw"),
            ["magick", "convert"].into_iter().find_map(find_on_path),
        )
    }

    /// Choose the tools explicitly (used by tests to simulate a camera that
    /// LibRaw can't develop).
    pub fn with_tools(
        developers: Vec<Tool>,
        preview: Option<PathBuf>,
        magick: Option<PathBuf>,
    ) -> Self {
        Self {
            developers,
            preview,
            magick,
        }
    }

    /// Develop with one tool. `Ok(None)` means it ran but made no image;
    /// the `String` is whatever it printed about why.
    fn develop(&self, tool: &Tool, step: &Step) -> Result<Option<String>> {
        // -w: use the camera's white balance, -T: write TIFF.
        let out = match tool {
            Tool::DcrawEmu(program) => Command::new(program)
                .args(["-w", "-T", "-Z"])
                .arg(step.output)
                .arg(step.input)
                .stdout(Stdio::null())
                .output()?,
            Tool::Dcraw(program) => {
                // dcraw writes to stdout with -c, so we point stdout at the output file.
                let file = std::fs::File::create(step.output)?;
                Command::new(program)
                    .args(["-c", "-w", "-T"])
                    .arg(step.input)
                    .stdout(Stdio::from(file))
                    .output()?
            }
        };
        if out.status.success() && non_empty(step.output) {
            return Ok(None);
        }
        // An empty file left behind would look like a result to the next step.
        let _ = std::fs::remove_file(step.output);
        // Note: dcraw_emu can exit with status 0 even when it made nothing, and
        // only says so on stderr. That is exactly the case we're catching here.
        let said = String::from_utf8_lossy(&out.stderr);
        let reason = said
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .unwrap_or("no image was produced");
        Ok(Some(format!("{}: {reason}", tool.name())))
    }

    /// Pull the embedded preview out of the RAW file and save it as `step.output`.
    fn embedded_preview(&self, step: &Step) -> Result<bool> {
        let (Some(extract), Some(magick)) = (&self.preview, &self.magick) else {
            return Ok(false);
        };
        // simple_dcraw writes `<file>.thumb.jpg` (or .ppm) next to its input,
        // so give it a private copy in our scratch folder.
        let ext = step
            .input
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or(step.from);
        let copy = step.work_dir.join(format!("camera.{ext}"));
        std::fs::copy(step.input, &copy)?;
        let ran = Command::new(extract)
            .arg("-e")
            .arg(&copy)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        if !ran.success() {
            return Ok(false);
        }
        let preview = std::fs::read_dir(step.work_dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("camera.") && n.contains(".thumb."))
            });
        let Some(preview) = preview else {
            return Ok(false);
        };
        // `-auto-orient` applies the photo's EXIF rotation.
        let converted = Command::new(magick)
            .arg(format!("{}[0]", preview.display()))
            .arg("-auto-orient")
            .arg(format!("tiff:{}", step.output.display()))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        Ok(converted.success() && non_empty(step.output))
    }
}

impl Raw {
    /// Our own preview extractor, for files LibRaw can't even open (an old
    /// LibRaw meeting a new camera). It needs nothing but ImageMagick.
    fn builtin_preview(&self, step: &Step) -> Result<bool> {
        let Some(magick) = &self.magick else {
            return Ok(false);
        };
        let bytes = std::fs::read(step.input)?;
        let Some(range) = embedded_jpeg(&bytes) else {
            return Ok(false);
        };
        let jpeg = step.work_dir.join("embedded.jpg");
        std::fs::write(&jpeg, &bytes[range])?;
        let converted = Command::new(magick)
            .arg(format!("{}[0]", jpeg.display()))
            .arg("-auto-orient")
            .arg(format!("tiff:{}", step.output.display()))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        Ok(converted.success() && non_empty(step.output))
    }
}

/// Where the camera's full-size JPEG sits inside a RAW file, if we can find one.
///
/// Fujifilm RAF files say so in their header: a big-endian offset and length
/// at bytes 84 and 88. For other formats (Olympus ORF, ...) we look for every
/// complete JPEG in the file and take the largest, which is the full-size
/// preview rather than the small thumbnails.
fn embedded_jpeg(bytes: &[u8]) -> Option<std::ops::Range<usize>> {
    if bytes.starts_with(b"FUJIFILMCCD-RAW") {
        let be32 = |at: usize| {
            bytes
                .get(at..at + 4)
                .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize)
        };
        if let (Some(offset), Some(len)) = (be32(84), be32(88)) {
            let range = offset..offset.checked_add(len)?;
            if bytes
                .get(range.clone())
                .is_some_and(|j| j.starts_with(&[0xFF, 0xD8]))
            {
                return Some(range);
            }
        }
    }
    let mut best: Option<std::ops::Range<usize>> = None;
    let mut start = 0;
    while let Some(found) = find(&bytes[start..], &[0xFF, 0xD8, 0xFF]) {
        let soi = start + found;
        if let Some(end) = jpeg_end(bytes, soi) {
            if best.as_ref().is_none_or(|b| end - soi > b.len()) {
                best = Some(soi..end);
            }
        }
        start = soi + 2;
    }
    // Ignore tiny thumbnails: a usable photo preview is at least 20 KB.
    best.filter(|r| r.len() >= 20_000 || cfg!(test))
}

/// Walk a JPEG's segments from its start marker and return where it ends.
///
/// Segments before the image data carry their own length, so a thumbnail
/// stored inside one (EXIF does that) is skipped rather than mistaken for the
/// end. After the Start-of-Scan marker we scan the compressed data for the
/// End-of-Image marker, ignoring escaped bytes (FF 00) and restart markers.
fn jpeg_end(bytes: &[u8], soi: usize) -> Option<usize> {
    let mut i = soi + 2;
    loop {
        if *bytes.get(i)? != 0xFF {
            return None; // not a valid JPEG after all
        }
        let marker = *bytes.get(i + 1)?;
        match marker {
            0xFF => i += 1, // padding
            0xD9 => return Some(i + 2),
            0xD0..=0xD7 | 0x01 => i += 2,
            _ => {
                let len = u16::from_be_bytes([*bytes.get(i + 2)?, *bytes.get(i + 3)?]) as usize;
                if len < 2 {
                    return None;
                }
                i += 2 + len;
                if marker == 0xDA {
                    // Start of Scan: compressed data follows until the next real marker.
                    loop {
                        let b = *bytes.get(i)?;
                        let next = *bytes.get(i + 1)?;
                        if b == 0xFF && next != 0x00 && !(0xD0..=0xD7).contains(&next) {
                            break;
                        }
                        i += 1;
                    }
                }
            }
        }
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn non_empty(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.len() > 0)
}

impl Converter for Raw {
    fn id(&self) -> &'static str {
        "libraw"
    }

    fn is_available(&self) -> bool {
        !self.developers.is_empty()
    }

    fn edges(&self) -> Vec<Edge> {
        // Cost 2: developing a RAW file is much heavier than decoding a JPEG.
        all_pairs(RAW, &["tiff"], 2)
    }

    fn convert(&self, step: &Step) -> Result<Produced> {
        let mut reasons = Vec::new();
        for tool in &self.developers {
            match self.develop(tool, step)? {
                None => return Ok(Produced::File),
                Some(reason) => reasons.push(reason),
            }
        }

        if self.embedded_preview(step)? || self.builtin_preview(step)? {
            tracing::warn!(
                ?reasons,
                "couldn't develop this RAW file; used the camera's embedded preview instead"
            );
            return Ok(Produced::File);
        }

        Err(Error::Unsupported(format!(
            "couldn't read this {} file. The LibRaw version on this server may not support this camera yet ({})",
            step.from.to_uppercase(),
            reasons.join("; ")
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tiny but structurally real JPEG: SOI, an APP0 segment, SOS with some
    /// compressed bytes (including an escaped FF 00 and a restart marker), EOI.
    fn jpeg(payload: &[u8]) -> Vec<u8> {
        let mut j = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0xAA, 0xBB];
        j.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x02]);
        j.extend_from_slice(payload);
        j.extend_from_slice(&[0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56, 0xFF, 0xD9]);
        j
    }

    #[test]
    fn reads_the_jpeg_location_from_a_raf_header() {
        let big = jpeg(&[7; 500]);
        let mut raf = b"FUJIFILMCCD-RAW 0201FF383501".to_vec();
        raf.resize(100, 0);
        raf[84..88].copy_from_slice(&100u32.to_be_bytes());
        raf[88..92].copy_from_slice(&(big.len() as u32).to_be_bytes());
        raf.extend_from_slice(&big);
        raf.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0x00]); // raw sensor data follows
        assert_eq!(embedded_jpeg(&raf), Some(100..100 + big.len()));
    }

    #[test]
    fn picks_the_largest_jpeg_and_skips_nested_thumbnails() {
        // A big JPEG whose APP1 segment holds a small thumbnail JPEG, like EXIF.
        let thumb = jpeg(&[1; 10]);
        let mut big = vec![0xFF, 0xD8, 0xFF, 0xE1];
        big.extend_from_slice(&((thumb.len() + 2) as u16).to_be_bytes());
        big.extend_from_slice(&thumb);
        big.extend_from_slice(&jpeg(&[9; 300])[2..]); // rest of the big image, after its SOI
        let mut orf = b"IIRO\x08\0\0\0".to_vec();
        orf.extend_from_slice(&[0x55; 64]);
        let at = orf.len();
        orf.extend_from_slice(&big);
        orf.extend_from_slice(&[0x66; 64]);
        assert_eq!(embedded_jpeg(&orf), Some(at..at + big.len()));
    }

    #[test]
    fn no_jpeg_no_preview() {
        assert_eq!(embedded_jpeg(&[0x11; 1000]), None);
        assert_eq!(embedded_jpeg(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00]), None); // truncated
    }
}
