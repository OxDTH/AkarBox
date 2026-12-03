//! Image upscaling (2x / 4x).
//!
//! With Real-ESRGAN installed (`realesrgan-ncnn-vulkan`, https://github.com/xinntao/Real-ESRGAN)
//! a neural network redraws the detail. Without it, AkarBox falls back to
//! ImageMagick's Lanczos enlargement plus light sharpening, which is better
//! than a plain resize but can't invent detail. The UI says which one is used.

use crate::converter::{find_on_path, on_path, run_command, run_command_output};
use crate::{Error, Options, Registry, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

/// The upscaled image may be at most this many pixels wide or tall.
pub const MAX_OUTPUT_SIDE: u32 = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Photos: natural textures.
    Photo,
    /// Illustrations, drawings, logos, screenshots: clean edges and flat colour.
    Art,
}

impl Mode {
    pub fn parse(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "photo" => Ok(Self::Photo),
            "art" | "illustration" | "logo" => Ok(Self::Art),
            other => Err(Error::InvalidOptions(format!(
                "mode must be \"photo\" or \"art\", got {other:?}"
            ))),
        }
    }
}

/// Only 2x and 4x are offered.
pub fn parse_scale(s: &str) -> Result<u32> {
    match s.trim().trim_end_matches(['x', 'X']) {
        "2" => Ok(2),
        "4" => Ok(4),
        other => Err(Error::InvalidOptions(format!(
            "scale must be 2 or 4, got {other:?}"
        ))),
    }
}

enum Engine {
    RealEsrgan { program: PathBuf, models: PathBuf },
    Basic,
}

pub struct Upscaler {
    engine: Option<Engine>,
    /// ImageMagick, used by both engines (resizing, measuring, fallback).
    magick: Option<&'static str>,
}

/// What an upscale produced.
#[derive(Debug)]
pub struct Upscaled {
    pub path: PathBuf,
    pub ext: String,
    pub before: (u32, u32),
    pub after: (u32, u32),
}

impl Upscaler {
    /// Find Real-ESRGAN (on `PATH`, or the folder in `AKARBOX_REALESRGAN_DIR`),
    /// check it actually runs, and fall back to ImageMagick otherwise.
    pub fn detect() -> Self {
        let magick = ["magick", "convert"].into_iter().find(|p| on_path(p));
        if magick.is_none() {
            return Self {
                engine: None,
                magick,
            };
        }
        let program = std::env::var_os("AKARBOX_REALESRGAN_DIR")
            .map(|d| PathBuf::from(d).join("realesrgan-ncnn-vulkan"))
            .filter(|p| p.is_file())
            .or_else(|| find_on_path("realesrgan-ncnn-vulkan"));
        let engine = program
            .and_then(|program| {
                let models = std::env::var_os("AKARBOX_REALESRGAN_MODELS")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| program.with_file_name("models"));
                let found = models.join("realesrgan-x4plus.param").is_file();
                found.then_some(Engine::RealEsrgan { program, models })
            })
            .filter(|engine| {
                // It needs a working Vulkan device (a GPU, or Mesa's CPU driver).
                let ok = probe(engine, magick.unwrap());
                if !ok {
                    tracing::warn!("Real-ESRGAN found but it doesn't run here (no Vulkan device?), using basic upscaling");
                }
                ok
            })
            .unwrap_or(Engine::Basic);
        match &engine {
            Engine::RealEsrgan { .. } => tracing::info!("upscaling with Real-ESRGAN"),
            Engine::Basic => {
                tracing::info!("upscaling with ImageMagick (install Real-ESRGAN for AI upscaling)")
            }
        }
        Self {
            engine: Some(engine),
            magick,
        }
    }

    /// `"realesrgan"`, `"basic"`, or `None` if upscaling isn't available.
    pub fn engine(&self) -> Option<&'static str> {
        self.engine.as_ref().map(|e| match e {
            Engine::RealEsrgan { .. } => "realesrgan",
            Engine::Basic => "basic",
        })
    }

    fn magick(&self) -> Command {
        Command::new(self.magick.expect("checked by engine()"))
    }

    /// Width and height of the first frame of an image.
    pub fn dimensions(&self, image: &Path) -> Result<(u32, u32)> {
        let mut cmd = self.magick();
        cmd.arg(format!("{}[0]", image.display()))
            .args(["-format", "%w %h", "info:"]);
        let out = run_command_output(&mut cmd)?;
        let mut it = out.split_whitespace().filter_map(|n| n.parse().ok());
        match (it.next(), it.next()) {
            (Some(w), Some(h)) => Ok((w, h)),
            _ => Err(Error::Unsupported(format!(
                "couldn't read the image size from {out:?}"
            ))),
        }
    }

    /// Upscale `png` (a PNG file) by `scale` into `out` (also PNG).
    fn upscale_png(
        &self,
        png: &Path,
        out: &Path,
        scale: u32,
        mode: Mode,
        work: &Path,
    ) -> Result<()> {
        match self.engine.as_ref().ok_or_else(unavailable)? {
            Engine::RealEsrgan { program, models } => {
                // Both models enlarge 4x. For 2x we shrink the 4x result by half,
                // which keeps the restored detail and is sharper than a 2x model.
                let model = match mode {
                    Mode::Photo => "realesrgan-x4plus",
                    Mode::Art => "realesrgan-x4plus-anime",
                };
                let x4 = if scale == 4 {
                    out.to_path_buf()
                } else {
                    work.join("x4.png")
                };
                let mut cmd = Command::new(program);
                cmd.arg("-i")
                    .arg(png)
                    .arg("-o")
                    .arg(&x4)
                    .args(["-n", model, "-s", "4", "-f", "png", "-m"])
                    .arg(models);
                run_command(&mut cmd)?;
                if scale == 2 {
                    let mut cmd = self.magick();
                    cmd.arg(&x4)
                        .args(["-filter", "Lanczos", "-resize", "50%"])
                        .arg(format!("png:{}", out.display()));
                    run_command(&mut cmd)?;
                }
            }
            Engine::Basic => {
                // Resample in linear light with a sharp Lanczos filter, then sharpen.
                // Drawings get a stronger, tighter sharpen to keep edges crisp.
                let sharpen = match mode {
                    Mode::Photo => "0x0.8+0.8+0.01",
                    Mode::Art => "0x0.6+1.4+0.02",
                };
                let mut cmd = self.magick();
                cmd.arg(png)
                    .args([
                        "-colorspace",
                        "RGB",
                        "-filter",
                        "LanczosSharp",
                        "-distort",
                        "Resize",
                    ])
                    .arg(format!("{}%", scale * 100))
                    .args(["-colorspace", "sRGB", "-unsharp", sharpen])
                    .arg(format!("png:{}", out.display()));
                run_command(&mut cmd)?;
            }
        }
        Ok(())
    }

    /// The whole job: any image in, upscaled image out in the `target` format.
    ///
    /// 1. Turn the input into PNG with the normal converters (HEIC, RAW, WebP...).
    /// 2. Check the result won't be too big.
    /// 3. Upscale.
    /// 4. Convert to `target` (with `options`, e.g. JPEG quality).
    #[allow(clippy::too_many_arguments)]
    pub fn run(
        &self,
        registry: &Registry,
        input: &Path,
        from: &str,
        target: &str,
        scale: u32,
        mode: Mode,
        options: &Options,
        work: &Path,
    ) -> Result<Upscaled> {
        self.engine.as_ref().ok_or_else(unavailable)?;

        let png = if from == "png" {
            input.to_path_buf()
        } else {
            let dir = work.join("to-png");
            std::fs::create_dir_all(&dir)?;
            let plan = registry.plan(from, "png")?;
            let out = registry.execute(&plan, input, &dir, &Options::default())?;
            if out.ext != "png" {
                return Err(Error::Unsupported(
                    "this file holds several images; upscale one at a time".into(),
                ));
            }
            out.path
        };

        let before = self.dimensions(&png)?;
        let after = (before.0 * scale, before.1 * scale);
        if after.0 > MAX_OUTPUT_SIDE || after.1 > MAX_OUTPUT_SIDE {
            return Err(Error::InvalidOptions(format!(
                "a {}x{} image would become {}x{} px; the limit is {MAX_OUTPUT_SIDE} px per side. Try 2x or a smaller image",
                before.0, before.1, after.0, after.1
            )));
        }

        let up = work.join("upscaled.png");
        self.upscale_png(&png, &up, scale, mode, work)?;

        if target == "png" && options == &Options::default() {
            return Ok(Upscaled {
                path: up,
                ext: "png".into(),
                before,
                after,
            });
        }
        let dir = work.join("to-target");
        std::fs::create_dir_all(&dir)?;
        let plan = registry.plan("png", target)?;
        let out = registry.execute(&plan, &up, &dir, options)?;
        let after = self.dimensions(&out.path).unwrap_or(after);
        Ok(Upscaled {
            path: out.path,
            ext: out.ext,
            before,
            after,
        })
    }
}

fn unavailable() -> Error {
    Error::Unsupported("upscaling needs ImageMagick, which isn't installed on this server".into())
}

/// Run Real-ESRGAN once on a tiny image to make sure a Vulkan device works.
fn probe(engine: &Engine, magick: &str) -> bool {
    let Engine::RealEsrgan { program, models } = engine else {
        return true;
    };
    let Ok(dir) = tempfile::tempdir() else {
        return false;
    };
    let (input, output) = (dir.path().join("in.png"), dir.path().join("out.png"));
    let made = run_command(
        Command::new(magick)
            .args(["-size", "16x16", "xc:gray"])
            .arg(&input),
    );
    made.is_ok()
        && run_command(
            Command::new(program)
                .arg("-i")
                .arg(&input)
                .arg("-o")
                .arg(&output)
                .args(["-n", "realesrgan-x4plus-anime", "-s", "4", "-m"])
                .arg(models),
        )
        .is_ok()
        && output.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_parameters() {
        assert_eq!(parse_scale("2").unwrap(), 2);
        assert_eq!(parse_scale("4x").unwrap(), 4);
        assert!(parse_scale("3").is_err());
        assert!(parse_scale("").is_err());
        assert_eq!(Mode::parse("Photo").unwrap(), Mode::Photo);
        assert_eq!(Mode::parse("illustration").unwrap(), Mode::Art);
        assert!(Mode::parse("cartoon").is_err());
    }
}
