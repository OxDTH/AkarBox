//! The `Converter` trait: the plug-in interface every converter implements.

use crate::{Error, Options, Result};
use std::path::{Path, PathBuf};
use std::process::Command;

/// One conversion a converter can do, e.g. `png -> jpg`.
#[derive(Debug, Clone)]
pub struct Edge {
    pub from: &'static str,
    pub to: &'static str,
    /// Lower is better. The planner adds costs along a path and picks the cheapest,
    /// so use a higher cost for slow or lossy conversions.
    pub cost: u32,
}

/// Everything a converter needs to perform one step.
#[derive(Debug)]
pub struct Step<'a> {
    pub input: &'a Path,
    pub output: &'a Path,
    pub from: &'a str,
    pub to: &'a str,
    /// A private scratch directory for this step (deleted afterwards).
    pub work_dir: &'a Path,
    /// User settings. Only the *last* step of a plan receives the user's options;
    /// intermediate steps get the defaults so settings aren't applied twice.
    pub options: &'a Options,
}

/// What a conversion step produced.
///
/// Most converters write exactly one file to `step.output` and return `File`.
/// Some inputs naturally become several files (a 10-page PDF -> 10 PNGs); those
/// converters return every file in order, and AkarBox zips them up.
#[derive(Debug)]
pub enum Produced {
    File,
    Pages(Vec<PathBuf>),
}

/// A trait is like an interface: a set of methods a type promises to provide.
///
/// `Send + Sync` means a converter can be shared between threads, which the server
/// needs because many requests run at the same time.
///
/// Conversions are plain blocking functions (they mostly wait on an external
/// program). The server runs them on a background thread pool so they don't block
/// the async web server.
pub trait Converter: Send + Sync {
    /// Short, stable id such as `"ffmpeg"`. Shown in the UI.
    fn id(&self) -> &'static str;

    /// Is the backing tool installed? Unavailable converters are skipped, so AkarBox
    /// still works (with fewer formats) on a machine without, say, LibreOffice.
    fn is_available(&self) -> bool;

    /// All conversions this converter supports.
    fn edges(&self) -> Vec<Edge>;

    /// Convert `step.input` into `step.output` (or into several files, see [`Produced`]).
    fn convert(&self, step: &Step) -> Result<Produced>;

    /// The GPU encoder in use, if this converter has one (shown in the UI).
    ///
    /// This is a *default method*: converters that don't override it get `None`.
    fn hardware_acceleration(&self) -> Option<&'static str> {
        None
    }
}

/// Helper: build every `from -> to` edge between two lists, skipping `x -> x`.
pub(crate) fn all_pairs(from: &[&'static str], to: &[&'static str], cost: u32) -> Vec<Edge> {
    // Iterators are lazy pipelines; `collect()` runs them and builds the Vec.
    from.iter()
        .flat_map(|&f| to.iter().map(move |&t| (f, t)))
        .filter(|(f, t)| f != t)
        .map(|(from, to)| Edge { from, to, cost })
        .collect()
}

/// Helper: `x -> x` edges, meaning "compress without changing the format".
pub(crate) fn same_format(formats: &[&'static str], cost: u32) -> Vec<Edge> {
    formats
        .iter()
        .map(|&f| Edge {
            from: f,
            to: f,
            cost,
        })
        .collect()
}

/// Size of a file in bytes.
pub(crate) fn file_size(path: &Path) -> Result<u64> {
    Ok(std::fs::metadata(path)?.len())
}

/// Run an external program and turn a non-zero exit code into an [`Error`].
pub fn run_command(cmd: &mut Command) -> Result<()> {
    run_command_output(cmd).map(|_| ())
}

/// Like [`run_command`], but returns what the program printed to stdout.
pub fn run_command_output(cmd: &mut Command) -> Result<String> {
    let program = cmd.get_program().to_string_lossy().into_owned();
    tracing::debug!(?cmd, "running");
    let out = cmd.output()?; // `?` converts io::Error -> Error::Io via `#[from]`
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        // Keep the message short: only the last few lines are usually useful.
        let tail: Vec<&str> = stderr.lines().rev().take(8).collect();
        let stderr = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
        Err(explain_failure(program, stderr))
    }
}

/// Turn a few well-known tool errors into advice a person can act on.
fn explain_failure(program: String, stderr: String) -> Error {
    if stderr.contains("cache resources exhausted")
        || stderr.contains("width or height exceeds limit")
    {
        // ImageMagick hit the memory/disk ceiling in its policy.xml. Debian's
        // default (256 MiB memory, 1 GiB disk) is too small for big images.
        return Error::Unsupported(
            "this image is too large for ImageMagick's memory limits on this server. \
             Try a smaller size (for upscaling, 2x instead of 4x), or raise the \
             limits in /etc/ImageMagick-6/policy.xml (the AkarBox Docker image already does)"
                .into(),
        );
    }
    Error::CommandFailed { program, stderr }
}

/// Returns true if `program` can be found on `PATH`.
pub(crate) fn on_path(program: &str) -> bool {
    find_on_path(program).is_some()
}

pub(crate) fn find_on_path(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(program))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod failure_tests {
    use super::*;

    #[test]
    fn imagemagick_limits_get_a_helpful_message() {
        let err = explain_failure("convert".into(), "convert-im6.q16: cache resources exhausted `input-0.png' @ error/cache.c/OpenPixelCache/4125.".into());
        assert!(
            err.to_string()
                .contains("too large for ImageMagick's memory limits"),
            "{err}"
        );
        let other = explain_failure("convert".into(), "no decode delegate".into());
        assert!(matches!(other, Error::CommandFailed { .. }));
    }

    #[test]
    fn real_limit_hit_is_explained() {
        // Reproduce the Debian limits with ImageMagick's environment variables.
        if !on_path("convert") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("in.png");
        run_command(
            Command::new("convert")
                .args(["-size", "1500x1000", "xc:gray"])
                .arg(&input),
        )
        .unwrap();
        let err = run_command(
            Command::new("convert")
                .env("MAGICK_MEMORY_LIMIT", "8MiB")
                .env("MAGICK_MAP_LIMIT", "8MiB")
                .env("MAGICK_DISK_LIMIT", "8MiB")
                .arg(&input)
                .args(["-resize", "400%"])
                .arg(dir.path().join("out.png")),
        )
        .unwrap_err();
        assert!(err.to_string().contains("memory limits"), "{err}");
    }
}
