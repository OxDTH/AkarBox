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

        if self.embedded_preview(step)? {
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
