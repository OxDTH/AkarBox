use crate::converter::{
    all_pairs, find_on_path, run_command, run_command_output, Converter, Edge, Produced, Step,
};
use crate::{Error, Result};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// Archives we can read, and the ones we can write.
const READS: &[&str] = &[
    "zip", "7z", "rar", "tar", "tar.gz", "tar.bz2", "tar.xz", "gz",
];
const WRITES: &[&str] = &["zip", "7z", "tar", "tar.gz", "tar.xz"];

/// Default limits against "zip bombs": a tiny archive that unpacks to terabytes.
const DEFAULT_MAX_UNPACKED_MB: u64 = 4096;
const MAX_ENTRIES: usize = 100_000;

/// Converts between archive formats with libarchive's `bsdtar`
/// (https://libarchive.org): unpack into a scratch folder, then pack again.
///
/// Archives come from strangers, so before unpacking we list every entry and
/// refuse the whole archive if any entry could escape the scratch folder
/// (`../../etc/passwd`, `/etc/passwd`, a link pointing outside) or if it would
/// unpack to more than the size limit.
pub struct Archive {
    bsdtar: Option<PathBuf>,
    max_unpacked: u64,
}

impl Archive {
    /// `AKARBOX_MAX_UNPACKED_MB` sets the size limit (default 4096 MB).
    pub fn detect() -> Self {
        let mb = std::env::var("AKARBOX_MAX_UNPACKED_MB")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_MAX_UNPACKED_MB);
        Self {
            bsdtar: find_on_path("bsdtar"),
            max_unpacked: mb * 1024 * 1024,
        }
    }

    /// Same as `detect`, with an explicit size limit (used by tests).
    pub fn with_limit_mb(mb: u64) -> Self {
        Self {
            max_unpacked: mb * 1024 * 1024,
            ..Self::detect()
        }
    }

    fn bsdtar(&self) -> Command {
        Command::new(self.bsdtar.as_ref().expect("checked by is_available"))
    }

    /// List the archive and check every entry before anything is written.
    fn check(&self, input: &Path) -> Result<()> {
        let listing = run_command_output(self.bsdtar().arg("-tvf").arg(input))?;
        let mut total: u64 = 0;
        let mut count = 0;
        for line in listing.lines().filter(|l| !l.trim().is_empty()) {
            let entry = parse_listing_line(line)
                .ok_or_else(|| unsafe_archive(format!("couldn't read the entry {line:?}")))?;
            count += 1;
            if count > MAX_ENTRIES {
                return Err(unsafe_archive(format!(
                    "it has more than {MAX_ENTRIES} entries"
                )));
            }
            if !is_safe_path(&entry.name) {
                return Err(unsafe_archive(format!(
                    "the entry {:?} points outside the archive",
                    entry.name
                )));
            }
            if let Some(target) = &entry.link {
                // A link target is resolved from the link's own folder.
                let base = Path::new(&entry.name).parent().unwrap_or(Path::new(""));
                if !is_safe_path(&base.join(target).to_string_lossy()) {
                    return Err(unsafe_archive(format!(
                        "the link {:?} points outside the archive",
                        entry.name
                    )));
                }
            }
            total = total.saturating_add(entry.size);
            if total > self.max_unpacked {
                return Err(too_big(self.max_unpacked));
            }
        }
        Ok(())
    }

    /// Unpack a single gzip-compressed file (not a tar) into `dir`.
    fn gunzip(&self, input: &Path, dir: &Path) -> Result<()> {
        let bytes = std::fs::read(input)?;
        // The last 4 bytes of a gzip file hold the unpacked size (mod 4 GiB).
        if let Some(tail) = bytes.len().checked_sub(4).map(|i| &bytes[i..]) {
            let size = u32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]) as u64;
            if size > self.max_unpacked {
                return Err(too_big(self.max_unpacked));
            }
        }
        let name = gzip_original_name(&bytes).unwrap_or_else(|| "file".into());
        let out = std::fs::File::create(dir.join(name))?;
        let mut cmd = Command::new("gzip");
        cmd.arg("-dc").arg(input).stdout(out);
        run_command(&mut cmd)
    }
}

impl Converter for Archive {
    fn id(&self) -> &'static str {
        "libarchive"
    }

    fn is_available(&self) -> bool {
        self.bsdtar.is_some()
    }

    fn edges(&self) -> Vec<Edge> {
        all_pairs(READS, WRITES, 1)
    }

    fn convert(&self, step: &Step) -> Result<Produced> {
        let unpacked = step.work_dir.join("unpacked");
        std::fs::create_dir_all(&unpacked)?;

        if step.from == "gz" {
            self.gunzip(step.input, &unpacked)?;
        } else {
            self.check(step.input)?;
            let mut cmd = self.bsdtar();
            cmd.args([
                "-x",
                "--no-same-owner",
                "--no-acls",
                "--no-xattrs",
                "--no-fflags",
                "-f",
            ])
            .arg(step.input)
            .arg("-C")
            .arg(&unpacked);
            run_command(&mut cmd)?;
        }

        // Belt and braces: measure what actually landed on disk.
        if dir_size(&unpacked)? > self.max_unpacked {
            return Err(too_big(self.max_unpacked));
        }

        // Pack the top-level entries again. `-a` picks the format and the
        // compression from the output's extension (.zip, .7z, .tar.gz...).
        let mut names: Vec<String> = std::fs::read_dir(&unpacked)?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .map(|n| {
                if n.starts_with('-') {
                    format!("./{n}")
                } else {
                    n
                }
            })
            .collect();
        if names.is_empty() {
            return Err(Error::Unsupported("the archive is empty".into()));
        }
        names.sort();
        let mut cmd = self.bsdtar();
        cmd.arg("-a")
            .arg("-cf")
            .arg(step.output)
            .arg("-C")
            .arg(&unpacked)
            .args(&names);
        run_command(&mut cmd)?;
        Ok(Produced::File)
    }
}

fn unsafe_archive(reason: String) -> Error {
    Error::Unsupported(format!("refusing to unpack this archive: {reason}"))
}

fn too_big(limit: u64) -> Error {
    Error::Unsupported(format!(
        "refusing to unpack this archive: it would take more than {} MB",
        limit / (1024 * 1024)
    ))
}

/// One line of `bsdtar -tv`: mode, links, owner, group, size, month, day,
/// time-or-year, then the name (which may contain spaces) and `-> target` for links.
#[derive(Debug, PartialEq)]
struct Entry {
    size: u64,
    name: String,
    link: Option<String>,
}

fn parse_listing_line(line: &str) -> Option<Entry> {
    // Walk past the first 8 whitespace-separated fields, remembering where we are.
    let mut rest = line;
    let mut fields = Vec::with_capacity(8);
    for _ in 0..8 {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace)?;
        fields.push(&rest[..end]);
        rest = &rest[end..];
    }
    let mode = fields[0];
    let size = fields[4].parse().ok()?;
    let name_part = rest.strip_prefix(' ')?;
    let (name, link) = match mode.chars().next()? {
        'l' => {
            let (n, t) = name_part.split_once(" -> ")?;
            (n, Some(t.to_string()))
        }
        'h' => {
            let (n, t) = name_part.split_once(" link to ")?;
            (n, Some(t.to_string()))
        }
        _ => (name_part, None),
    };
    Some(Entry {
        size,
        name: name.to_string(),
        link,
    })
}

/// True if `path` stays inside the folder it is unpacked into.
fn is_safe_path(path: &str) -> bool {
    if path.starts_with('/') || path.starts_with('\\') || path.chars().nth(1) == Some(':') {
        return false; // absolute (Unix, Windows) paths
    }
    let mut depth: i32 = 0;
    for part in Path::new(&path.replace('\\', "/")).components() {
        match part {
            Component::ParentDir => depth -= 1,
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::RootDir | Component::Prefix(_) => return false,
        }
        if depth < 0 {
            return false;
        }
    }
    true
}

/// The original file name stored in a gzip header (if any), without folders.
fn gzip_original_name(bytes: &[u8]) -> Option<String> {
    const FEXTRA: u8 = 0x04;
    const FNAME: u8 = 0x08;
    let flags = *bytes.get(3)?;
    if flags & FNAME == 0 {
        return None;
    }
    let mut pos = 10;
    if flags & FEXTRA != 0 {
        let len = u16::from_le_bytes([*bytes.get(10)?, *bytes.get(11)?]) as usize;
        pos = 12 + len;
    }
    let end = pos + bytes.get(pos..)?.iter().position(|&b| b == 0)?;
    let name = String::from_utf8_lossy(&bytes[pos..end]);
    let base = name.rsplit(['/', '\\']).next()?.to_string();
    (!base.is_empty() && base != "." && base != "..").then_some(base)
}

fn dir_size(dir: &Path) -> Result<u64> {
    let mut total = 0;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let meta = entry.path().symlink_metadata()?;
        total += if meta.is_dir() {
            dir_size(&entry.path())?
        } else {
            meta.len()
        };
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_listing_lines() {
        let e = parse_listing_line(
            "-rw-r--r--  0 root   root        6 Nov 30 20:07 dir with space/a b.txt",
        )
        .unwrap();
        assert_eq!(
            (e.size, e.name.as_str(), e.link),
            (6, "dir with space/a b.txt", None)
        );
        let l = parse_listing_line("lrwxrwxrwx  0 0      0           0 Jan  1  1970 lnk -> /etc")
            .unwrap();
        assert_eq!((l.name.as_str(), l.link.as_deref()), ("lnk", Some("/etc")));
    }

    #[test]
    fn spots_unsafe_paths() {
        for ok in ["a.txt", "dir/a.txt", "./dir/../a.txt", "dir/sub/../../a"] {
            assert!(is_safe_path(ok), "{ok} should be safe");
        }
        for bad in [
            "../a",
            "dir/../../a",
            "/etc/passwd",
            "C:\\\\x",
            "..\\\\x",
            "a/../../b",
        ] {
            assert!(!is_safe_path(bad), "{bad} should be refused");
        }
    }

    #[test]
    fn reads_gzip_file_name() {
        let mut h = vec![0x1f, 0x8b, 8, FNAME_FLAG, 0, 0, 0, 0, 0, 3];
        h.extend_from_slice(b"../notes.txt\0");
        assert_eq!(gzip_original_name(&h).as_deref(), Some("notes.txt"));
    }
    const FNAME_FLAG: u8 = 0x08;
}
