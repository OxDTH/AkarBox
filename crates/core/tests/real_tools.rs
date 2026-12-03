//! Integration tests that run the real external tools.
//!
//! Files in `tests/` are compiled as separate programs that use the crate like
//! any other user would (only `pub` items are visible). Each test skips itself
//! when a tool it needs isn't installed, so `cargo test` works everywhere.

use akarbox_core::converters::{Archive, Ffmpeg, HwEncoder, ImageMagick, Raw, RawTool};
use akarbox_core::upscale::{Mode, Upscaler};
use akarbox_core::{detect_format, pdf, Compression, Options, Registry};
use std::path::{Path, PathBuf};
use std::process::Command;

fn has(program: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {program}"))
        .output()
        .is_ok_and(|o| o.status.success())
}

/// Skip the test (by returning early) unless every program is installed.
macro_rules! require {
    ($($program:expr),+) => {
        $(if !has($program) {
            eprintln!("skipping: {} not installed", $program);
            return;
        })+
    };
}

fn run(cmd: &mut Command) {
    let status = cmd.status().expect("spawn");
    assert!(status.success(), "{cmd:?} failed");
}

/// Make a PDF with `pages` pages using ImageMagick.
fn make_pdf(dir: &Path, name: &str, pages: usize) -> PathBuf {
    let path = dir.join(name);
    let mut cmd = Command::new("convert");
    for i in 0..pages {
        cmd.args(["-size", "200x100", &format!("xc:rgb({},100,200)", i * 40)]);
    }
    cmd.arg(&path);
    run(&mut cmd);
    path
}

fn header(path: &Path) -> Vec<u8> {
    let mut bytes = std::fs::read(path).unwrap();
    bytes.truncate(4096);
    bytes
}

#[test]
fn multi_page_pdf_becomes_zip_of_pages() {
    require!("convert", "gs");
    let dir = tempfile::tempdir().unwrap();
    let pdf_file = make_pdf(dir.path(), "doc.pdf", 3);

    let registry = Registry::with_builtin();
    let plan = registry.plan("pdf", "png").unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    let out = registry
        .execute(&plan, &pdf_file, &work, &Options::default())
        .unwrap();

    assert_eq!(out.ext, "zip");
    let archive = zip::ZipArchive::new(std::fs::File::open(&out.path).unwrap()).unwrap();
    assert_eq!(archive.len(), 3);
}

#[test]
fn single_page_pdf_stays_a_single_image() {
    require!("convert", "gs");
    let dir = tempfile::tempdir().unwrap();
    let pdf_file = make_pdf(dir.path(), "one.pdf", 1);
    let out = dir.path().join("out.jpg");
    let ext = Registry::with_builtin()
        .convert(&pdf_file, "pdf", "jpg", &out)
        .unwrap();
    assert_eq!(ext, "jpg");
    assert_eq!(detect_format("x", &header(&out)).unwrap().ext, "jpg");
}

#[test]
fn image_options_resize_and_quality() {
    require!("convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("big.png");
    run(Command::new("convert")
        .args(["-size", "1000x500", "plasma:"])
        .arg(&input));

    let registry = Registry::with_builtin();
    let plan = registry.plan("png", "jpg").unwrap();
    let options = Options {
        quality: Some(40),
        max_width: Some(200),
        ..Options::default()
    };
    let out = registry
        .execute(&plan, &input, dir.path(), &options)
        .unwrap();

    let size = Command::new("identify")
        .args(["-format", "%wx%h %Q"])
        .arg(&out.path)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&size.stdout), "200x100 40");
}

#[test]
fn heic_converts_via_libheif() {
    require!("heif-enc", "convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("photo.png");
    run(Command::new("convert")
        .args(["-size", "64x48", "gradient:red-blue"])
        .arg(&png));
    let heic = dir.path().join("photo.heic");
    run(Command::new("heif-enc").arg("-o").arg(&heic).arg(&png));

    // Detected from its bytes even with a misleading name.
    assert_eq!(
        detect_format("IMG_0001.jpg", &header(&heic)).unwrap().ext,
        "heic"
    );

    let registry = Registry::with_builtin();
    let targets: Vec<_> = registry
        .targets("heic")
        .iter()
        .map(|t| t.format.ext)
        .collect();
    for ext in ["jpg", "png", "webp"] {
        assert!(targets.contains(&ext), "heic should convert to {ext}");
    }
    // heic -> png (libheif) -> jpg (ImageMagick), and the options still apply.
    let plan = registry.plan("heic", "jpg").unwrap();
    let options = Options {
        max_width: Some(32),
        ..Options::default()
    };
    let out = registry
        .execute(&plan, &heic, dir.path(), &options)
        .unwrap();
    assert_eq!(detect_format("x", &header(&out.path)).unwrap().ext, "jpg");
    let size = Command::new("identify")
        .args(["-format", "%wx%h"])
        .arg(&out.path)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&size.stdout), "32x24");
}

#[test]
fn audio_bitrate_option() {
    require!("ffmpeg", "ffprobe");
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("tone.wav");
    run(Command::new("ffmpeg")
        .args(["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=2"])
        .arg(&wav));

    let registry = Registry::with_builtin();
    let plan = registry.plan("wav", "mp3").unwrap();
    let options = Options {
        audio_bitrate_kbps: Some(64),
        ..Options::default()
    };
    let out = registry.execute(&plan, &wav, dir.path(), &options).unwrap();

    let probe = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=bit_rate",
            "-of",
            "csv=p=0",
        ])
        .arg(&out.path)
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&probe.stdout).trim(), "64000");
}

#[test]
fn pdf_merge_and_split() {
    require!("qpdf", "convert");
    let dir = tempfile::tempdir().unwrap();
    let a = make_pdf(dir.path(), "a.pdf", 2);
    let b = make_pdf(dir.path(), "b.pdf", 3);

    let merged = dir.path().join("merged.pdf");
    pdf::merge(&[a, b], &merged).unwrap();
    assert_eq!(pdf::page_count(&merged).unwrap(), 5);

    let split = dir.path().join("split.pdf");
    pdf::extract_pages(&merged, "1-2, 5", &split).unwrap();
    assert_eq!(pdf::page_count(&split).unwrap(), 3);

    assert!(pdf::extract_pages(&merged, "6", &split).is_err());
}

/// Runs a whole plan with `options` and returns (output path, extension, tempdir).
/// The `TempDir` is returned so the files live until the test ends.
fn convert_with(
    registry: &Registry,
    input: &Path,
    from: &str,
    to: &str,
    options: &Options,
) -> (PathBuf, String, tempfile::TempDir) {
    let work = tempfile::tempdir().unwrap();
    let plan = registry.plan(from, to).unwrap();
    let out = registry
        .execute(&plan, input, work.path(), options)
        .unwrap();
    (out.path, out.ext, work)
}

fn size(path: &Path) -> u64 {
    std::fs::metadata(path).unwrap().len()
}

#[test]
fn camera_raw_develops_to_jpg() {
    require!("dcraw_emu", "convert");
    let dng = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tiny.dng");
    // DNG is a TIFF inside, so the extension decides.
    assert_eq!(detect_format("tiny.dng", &header(&dng)).unwrap().ext, "dng");

    let registry = Registry::with_builtin();
    let (out, ext, _work) = convert_with(&registry, &dng, "dng", "jpg", &Options::default());
    assert_eq!(ext, "jpg");
    assert_eq!(detect_format("x", &header(&out)).unwrap().ext, "jpg");
}

#[test]
fn image_target_size_is_respected() {
    require!("convert");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("photo.png");
    // Random noise barely compresses, which makes it a tough test.
    run(Command::new("convert")
        .args(["-size", "1600x1200", "plasma:", "+noise", "Random"])
        .arg(&input));

    let registry = Registry::with_builtin();
    for (to, kb) in [("jpg", 100), ("webp", 50), ("png", 200)] {
        let options = Options {
            target_size_kb: Some(kb),
            ..Options::default()
        };
        let (out, _, _work) = convert_with(&registry, &input, "png", to, &options);
        let bytes = size(&out);
        assert!(
            bytes <= u64::from(kb) * 1000,
            "{to}: {bytes} bytes > {kb} KB"
        );
        assert_eq!(detect_format("x", &header(&out)).unwrap().ext, to);
    }
}

#[test]
fn same_format_image_compression_never_grows() {
    require!("convert");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("photo.jpg");
    run(Command::new("convert")
        .args(["-size", "800x600", "plasma:", "-quality", "98"])
        .arg(&input));

    let registry = Registry::with_builtin();
    for level in [
        Compression::Light,
        Compression::Balanced,
        Compression::Strong,
    ] {
        let options = Options {
            compression: Some(level),
            ..Options::default()
        };
        let (out, _, _work) = convert_with(&registry, &input, "jpg", "jpg", &options);
        assert!(
            size(&out) < size(&input),
            "{level:?} should shrink a quality-98 JPEG"
        );
    }
    // Compressing the already-compressed result again must not make it bigger.
    let (once, _, _w1) = convert_with(&registry, &input, "jpg", "jpg", &Options::default());
    let (twice, _, _w2) = convert_with(&registry, &once, "jpg", "jpg", &Options::default());
    assert!(size(&twice) <= size(&once));
}

#[test]
fn pdf_compression_and_target_size() {
    require!("convert", "gs");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("scan.pdf");
    // A "scanned" page: a big 300 DPI image.
    run(Command::new("convert")
        .args([
            "-size",
            "2400x3300",
            "plasma:",
            "-units",
            "PixelsPerInch",
            "-density",
            "300",
        ])
        .arg(&input));
    let original = size(&input);

    let registry = Registry::with_builtin();
    let (out, _, _w) = convert_with(&registry, &input, "pdf", "pdf", &Options::default());
    assert!(
        size(&out) * 10 < original * 6,
        "balanced should save at least 40%"
    );
    assert_eq!(detect_format("x", &header(&out)).unwrap().ext, "pdf");

    let options = Options {
        target_size_kb: Some(300),
        ..Options::default()
    };
    let (out, _, _w) = convert_with(&registry, &input, "pdf", "pdf", &options);
    assert!(size(&out) <= 300_000, "{} bytes", size(&out));
}

#[test]
fn video_compression_and_gpu_fallback() {
    require!("ffmpeg", "ffprobe");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("clip.mp4");
    run(Command::new("ffmpeg")
        .args([
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=640x360:d=2",
            "-f",
            "lavfi",
        ])
        .args([
            "-i",
            "sine=d=2",
            "-c:v",
            "libx264",
            "-crf",
            "10",
            "-shortest",
        ])
        .arg(&input));

    let registry = Registry::with_builtin();
    let options = Options {
        compression: Some(Compression::Strong),
        ..Options::default()
    };
    let (out, _, _w) = convert_with(&registry, &input, "mp4", "mp4", &options);
    assert!(size(&out) < size(&input));

    // Pretend an NVIDIA GPU is present. There is none in CI, so NVENC fails and
    // the converter must quietly retry on the CPU.
    let gpu = Registry::new(vec![Box::new(Ffmpeg::with_hardware(HwEncoder::Nvenc))]);
    let (out, ext, _w) = convert_with(&gpu, &input, "mp4", "mov", &Options::default());
    assert_eq!(ext, "mov");
    assert!(size(&out) > 0);
}

/// Build a small folder tree with spaces in names and a nested folder.
fn sample_tree(dir: &Path) -> PathBuf {
    let src = dir.join("src");
    std::fs::create_dir_all(src.join("photos 2024/raw")).unwrap();
    std::fs::write(src.join("photos 2024/raw/a b.txt"), "hello").unwrap();
    std::fs::write(src.join("readme.md"), "# hi").unwrap();
    src
}

fn listing(archive: &Path) -> Vec<String> {
    let out = Command::new("bsdtar")
        .arg("-tf")
        .arg(archive)
        .output()
        .unwrap();
    let mut names: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim_start_matches("./").trim_end_matches('/').to_string())
        .filter(|l| !l.is_empty() && l != ".")
        .collect();
    names.sort();
    names
}

#[test]
fn archives_convert_and_keep_folders() {
    require!("bsdtar");
    let dir = tempfile::tempdir().unwrap();
    let src = sample_tree(dir.path());
    let registry = Registry::with_builtin();
    let expected = [
        "photos 2024",
        "photos 2024/raw",
        "photos 2024/raw/a b.txt",
        "readme.md",
    ];

    for from in ["7z", "tar.gz", "tar.bz2", "zip", "tar.xz"] {
        let input = dir.path().join(format!("in.{from}"));
        run(Command::new("bsdtar")
            .arg("-a")
            .arg("-cf")
            .arg(&input)
            .arg("-C")
            .arg(&src)
            .args(["photos 2024", "readme.md"]));
        assert_eq!(
            detect_format(&format!("x.{from}"), &header(&input))
                .unwrap()
                .ext,
            from
        );

        let to = if from == "zip" { "7z" } else { "zip" };
        let (out, ext, _w) = convert_with(&registry, &input, from, to, &Options::default());
        assert_eq!(ext, to);
        assert_eq!(listing(&out), expected, "{from} -> {to}");
    }
}

#[test]
fn single_gzip_file_becomes_a_zip_with_its_name() {
    require!("bsdtar", "gzip");
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.txt");
    std::fs::write(&file, "some notes").unwrap();
    run(Command::new("gzip").arg("-k").arg(&file));
    let gz = dir.path().join("notes.txt.gz");
    let (out, _, _w) = convert_with(
        &Registry::with_builtin(),
        &gz,
        "gz",
        "zip",
        &Options::default(),
    );
    assert_eq!(listing(&out), ["notes.txt"]);
}

#[test]
fn unsafe_archives_are_refused() {
    require!("bsdtar", "python3");
    let dir = tempfile::tempdir().unwrap();
    // Python's tarfile can write the malicious entries bsdtar refuses to create.
    let script = r#"
import sys, tarfile, io
def add(t, name, data=b"x", link=None):
    i = tarfile.TarInfo(name)
    if link:
        i.type, i.linkname = tarfile.SYMTYPE, link
    else:
        i.size = len(data)
    t.addfile(i, None if link else io.BytesIO(data))
for path, entry in [("dotdot.tar", ("../../etc/passwd",)), ("abs.tar", ("/etc/passwd",)), ("link.tar", ("lnk", b"", "/etc"))]:
    with tarfile.open(sys.argv[1] + "/" + path, "w") as t:
        add(t, "ok.txt")
        add(t, *entry) if len(entry) < 3 else add(t, entry[0], link=entry[2])
"#;
    run(Command::new("python3")
        .args(["-I", "-c", script])
        .arg(dir.path()));

    let registry = Registry::with_builtin();
    for name in ["dotdot.tar", "abs.tar", "link.tar"] {
        let plan = registry.plan("tar", "zip").unwrap();
        let work = tempfile::tempdir().unwrap();
        let err = registry
            .execute(
                &plan,
                &dir.path().join(name),
                work.path(),
                &Options::default(),
            )
            .unwrap_err();
        assert!(
            err.to_string().contains("refusing to unpack"),
            "{name}: {err}"
        );
        assert!(
            !work.path().join("step0/unpacked/ok.txt").exists(),
            "{name}: nothing may be unpacked"
        );
    }
}

#[test]
fn archives_over_the_size_limit_are_refused() {
    require!("bsdtar");
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    std::fs::create_dir(&src).unwrap();
    // 3 MB of zeros compresses to a few KB: a small "zip bomb".
    std::fs::write(src.join("zeros.bin"), vec![0u8; 3 * 1024 * 1024]).unwrap();
    let input = dir.path().join("bomb.zip");
    run(Command::new("bsdtar")
        .arg("-a")
        .arg("-cf")
        .arg(&input)
        .arg("-C")
        .arg(&src)
        .arg("zeros.bin"));

    let registry = Registry::new(vec![Box::new(Archive::with_limit_mb(2))]);
    let plan = registry.plan("zip", "7z").unwrap();
    let work = tempfile::tempdir().unwrap();
    let err = registry
        .execute(&plan, &input, work.path(), &Options::default())
        .unwrap_err();
    assert!(err.to_string().contains("more than 2 MB"), "{err}");
}

#[test]
fn upscale_2x_and_4x_with_format_change_and_limits() {
    require!("convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("logo.png");
    run(Command::new("convert")
        .args([
            "-size",
            "64x48",
            "xc:white",
            "-fill",
            "black",
            "-draw",
            "circle 32,24 32,8",
        ])
        .arg(&input));

    let registry = Registry::with_builtin();
    let upscaler = Upscaler::detect();
    assert!(upscaler.engine().is_some());

    let work = tempfile::tempdir().unwrap();
    let out = upscaler
        .run(
            &registry,
            &input,
            "png",
            "png",
            4,
            Mode::Art,
            &Options::default(),
            work.path(),
        )
        .unwrap();
    assert_eq!(
        (out.before, out.after, out.ext.as_str()),
        ((64, 48), (256, 192), "png")
    );

    let work = tempfile::tempdir().unwrap();
    let opts = Options {
        quality: Some(80),
        ..Options::default()
    };
    let out = upscaler
        .run(
            &registry,
            &input,
            "png",
            "jpg",
            2,
            Mode::Photo,
            &opts,
            work.path(),
        )
        .unwrap();
    assert_eq!((out.after, out.ext.as_str()), ((128, 96), "jpg"));
    assert_eq!(detect_format("x", &header(&out.path)).unwrap().ext, "jpg");

    // 3000 px * 4 is over the 8192 px limit: a clear error, nothing produced.
    let big = dir.path().join("big.png");
    run(Command::new("convert")
        .args(["-size", "3000x10", "xc:gray"])
        .arg(&big));
    let work = tempfile::tempdir().unwrap();
    let err = upscaler
        .run(
            &registry,
            &big,
            "png",
            "png",
            4,
            Mode::Photo,
            &Options::default(),
            work.path(),
        )
        .unwrap_err();
    assert!(err.to_string().contains("8192"), "{err}");
}

#[test]
fn upscale_accepts_any_image_input() {
    require!("heif-enc", "convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("p.png");
    run(Command::new("convert")
        .args(["-size", "40x30", "gradient:red-blue"])
        .arg(&png));
    let heic = dir.path().join("p.heic");
    run(Command::new("heif-enc").arg("-o").arg(&heic).arg(&png));
    let work = tempfile::tempdir().unwrap();
    let out = Upscaler::detect()
        .run(
            &Registry::with_builtin(),
            &heic,
            "heic",
            "webp",
            2,
            Mode::Photo,
            &Options::default(),
            work.path(),
        )
        .unwrap();
    assert_eq!(
        (out.before, out.after, out.ext.as_str()),
        ((40, 30), (80, 60), "webp")
    );
}

fn which(program: &str) -> Option<PathBuf> {
    let out = Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {program}"))
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
}

/// A stand-in for dcraw_emu meeting a camera it doesn't know: it complains on
/// stderr, writes nothing, and still exits with status 0 (as the real one can).
fn failing_developer(dir: &Path) -> PathBuf {
    let path = dir.join("fake_dcraw_emu");
    std::fs::write(
        &path,
        "#!/bin/sh\necho 'Cannot decode file camera.raf' >&2\nexit 0\n",
    )
    .unwrap();
    run(Command::new("chmod").arg("+x").arg(&path));
    path
}

fn preview_dng() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/preview.dng")
}

#[test]
fn raw_develops_normally_when_libraw_knows_the_camera() {
    require!("dcraw_emu", "convert", "identify");
    let registry = Registry::with_builtin();
    let (out, _, _w) = convert_with(&registry, &preview_dng(), "dng", "png", &Options::default());
    let size = Command::new("identify")
        .args(["-format", "%wx%h"])
        .arg(&out)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&size.stdout),
        "64x48",
        "the full raw image, not the preview"
    );
}

#[test]
fn raw_falls_back_to_the_embedded_preview() {
    require!("simple_dcraw", "convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let raw = Raw::with_tools(
        vec![RawTool::DcrawEmu(failing_developer(dir.path()))],
        which("simple_dcraw"),
        which("convert"),
    );
    let registry = Registry::new(vec![Box::new(raw), Box::new(ImageMagick::detect())]);
    let (out, ext, _w) = convert_with(&registry, &preview_dng(), "dng", "jpg", &Options::default());
    assert_eq!(ext, "jpg");
    let size = Command::new("identify")
        .args(["-format", "%wx%h"])
        .arg(&out)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&size.stdout),
        "32x24",
        "the embedded preview"
    );
}

#[test]
fn raw_without_preview_gives_a_clear_error() {
    require!("convert");
    let dir = tempfile::tempdir().unwrap();
    let raw = Raw::with_tools(
        vec![RawTool::DcrawEmu(failing_developer(dir.path()))],
        None,
        which("convert"),
    );
    let registry = Registry::new(vec![Box::new(raw), Box::new(ImageMagick::detect())]);
    let plan = registry.plan("raf", "jpg").unwrap();
    let work = tempfile::tempdir().unwrap();
    let err = registry
        .execute(&plan, &preview_dng(), work.path(), &Options::default())
        .unwrap_err();
    let msg = err.to_string();
    assert!(
        msg.contains("may not support this camera") && msg.contains("Cannot decode"),
        "{msg}"
    );
    assert!(
        matches!(err, akarbox_core::Error::Unsupported(_)),
        "a 422, not a 500"
    );
}

/// RAF/ORF files from cameras newer than the installed LibRaw: LibRaw can't
/// even open them, but the camera's full-size JPEG inside is still usable.
#[test]
fn unknown_camera_raw_uses_the_embedded_jpeg() {
    require!("dcraw_emu", "convert", "identify");
    let dir = tempfile::tempdir().unwrap();
    let photo = dir.path().join("photo.jpg");
    run(Command::new("convert")
        .args(["-size", "640x480", "plasma:", "-quality", "92"])
        .arg(&photo));
    let jpeg = std::fs::read(&photo).unwrap();

    // Fujifilm: the header says where the JPEG is.
    let mut raf = b"FUJIFILMCCD-RAW 0201FF999999".to_vec();
    raf.resize(160, 0);
    raf[84..88].copy_from_slice(&160u32.to_be_bytes());
    raf[88..92].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
    raf.extend_from_slice(&jpeg);
    // Then the raw sensor data.
    raf.extend(std::iter::repeat_n(0xA5u8, 4096));

    // Olympus-style: a TIFF-like file with the JPEG somewhere inside.
    let mut orf = b"IIRO\x08\0\0\0".to_vec();
    orf.extend(std::iter::repeat_n(0x5Au8, 2048));
    orf.extend_from_slice(&jpeg);
    orf.extend(std::iter::repeat_n(0x5Au8, 2048));

    let registry = Registry::with_builtin();
    for (ext, bytes) in [("raf", raf), ("orf", orf)] {
        let input = dir.path().join(format!("new-camera.{ext}"));
        std::fs::write(&input, bytes).unwrap();
        assert_eq!(
            detect_format(&format!("x.{ext}"), &header(&input))
                .unwrap()
                .ext,
            ext
        );
        let (out, _, _w) = convert_with(&registry, &input, ext, "jpg", &Options::default());
        let size = Command::new("identify")
            .args(["-format", "%wx%h"])
            .arg(&out)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&size.stdout), "640x480", "{ext}");
    }
}
