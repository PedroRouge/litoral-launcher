//! The screenshots of an instance (`minecraft/screenshots`): list, small previews, full image, delete.
//! Images reach the window as `data:` URLs, which the content security policy already allows.

use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::paths::Paths;

const THUMB: (u32, u32) = (384, 216);
/// A 4K PNG screenshot stays well below this.
const MAX_BYTES: u64 = 40 * 1024 * 1024;
const MAX_SIDE: u32 = 16_384;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Screenshot {
    pub name: String,
    pub size: u64,
    /// Unix seconds of the file.
    pub taken: u64,
}

pub fn dir(paths: &Paths, instance_id: &str) -> Result<PathBuf> {
    Ok(paths.game_dir(instance_id)?.join("screenshots"))
}

fn mime_of(name: &str) -> Option<&'static str> {
    let ext = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        _ => None,
    }
}

/// An existing image directly inside the screenshots folder; names from the window can never leave it.
fn file(paths: &Paths, instance_id: &str, name: &str) -> Result<(PathBuf, fs::Metadata)> {
    if name.starts_with('.') || name.contains(['/', '\\', ':', '\0']) || mime_of(name).is_none() {
        return Err(Error::Invalid(format!("bad screenshot name: {name}")));
    }
    let path = dir(paths, instance_id)?.join(name);
    match fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() => Ok((path, m)),
        _ => Err(Error::NotFound(format!("screenshot {name}"))),
    }
}

fn seconds(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}

/// Newest first.
pub fn list(paths: &Paths, instance_id: &str) -> Result<Vec<Screenshot>> {
    let folder = dir(paths, instance_id)?;
    let rd = match fs::read_dir(&folder) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut out: Vec<Screenshot> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let (_, meta) = file(paths, instance_id, &name).ok()?;
            Some(Screenshot { size: meta.len(), taken: seconds(&meta), name })
        })
        .collect();
    out.sort_by(|a, b| b.taken.cmp(&a.taken).then_with(|| b.name.cmp(&a.name)));
    Ok(out)
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn read(path: &Path, meta: &fs::Metadata) -> Result<Vec<u8>> {
    if meta.len() > MAX_BYTES {
        return Err(Error::Invalid("that image is too big to show".into()));
    }
    Ok(fs::read(path)?)
}

/// The whole image.
pub fn image_url(paths: &Paths, instance_id: &str, name: &str) -> Result<String> {
    let (path, meta) = file(paths, instance_id, name)?;
    Ok(data_url(mime_of(name).unwrap_or("image/png"), &read(&path, &meta)?))
}

fn shrink(bytes: &[u8]) -> Result<Vec<u8>> {
    let bad = |e: image::ImageError| Error::Invalid(format!("that image cannot be read: {e}"));
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let small = reader.decode().map_err(bad)?.thumbnail(THUMB.0, THUMB.1).into_rgb8();
    let mut out = Vec::new();
    small.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Jpeg).map_err(bad)?;
    Ok(out)
}

/// A preview at most 384x216, kept in the cache so a gallery opens fast the second time.
pub fn thumbnail_url(paths: &Paths, instance_id: &str, name: &str) -> Result<String> {
    let (path, meta) = file(paths, instance_id, name)?;
    let cached = paths.cache().join("thumbs").join(instance_id).join(format!("{name}.{}-{}.jpg", seconds(&meta), meta.len()));
    let small = match fs::read(&cached) {
        Ok(b) => b,
        Err(_) => {
            let b = shrink(&read(&path, &meta)?)?;
            // Without a cache the preview is simply made again next time.
            if let Some(parent) = cached.parent() {
                let _ = fs::create_dir_all(parent).and_then(|()| fs::write(&cached, &b));
            }
            b
        }
    };
    Ok(data_url("image/jpeg", &small))
}

pub fn delete(paths: &Paths, instance_id: &str, name: &str) -> Result<()> {
    let (path, _) = file(paths, instance_id, name)?;
    Ok(fs::remove_file(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::new();
        image::RgbImage::from_pixel(w, h, image::Rgb([10, 200, 90]))
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn lists_previews_and_deletes_only_inside_the_folder() {
        let root = std::env::temp_dir().join(format!("ll-shots-{}", crate::util::now_ms()));
        let paths = Paths::new(root.clone());
        assert!(list(&paths, "a").unwrap().is_empty());
        let folder = dir(&paths, "a").unwrap();
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("one.png"), png(1920, 1080)).unwrap();
        fs::write(folder.join("notes.txt"), b"x").unwrap();
        fs::write(root.join("instances/a/secret.png"), b"x").unwrap();

        let shots = list(&paths, "a").unwrap();
        assert_eq!(shots.len(), 1);
        assert_eq!(shots[0].name, "one.png");
        let thumb = thumbnail_url(&paths, "a", "one.png").unwrap();
        assert!(thumb.starts_with("data:image/jpeg;base64,"));
        let bytes = base64::engine::general_purpose::STANDARD.decode(thumb.split_once(',').unwrap().1).unwrap();
        let small = image::load_from_memory(&bytes).unwrap();
        assert_eq!((small.width(), small.height()), (384, 216));
        assert_eq!(thumbnail_url(&paths, "a", "one.png").unwrap(), thumb);
        assert!(image_url(&paths, "a", "one.png").unwrap().starts_with("data:image/png;base64,"));

        for bad in ["../../secret.png", "..\\..\\secret.png", "notes.txt", "C:secret.png", ".hidden.png"] {
            assert!(delete(&paths, "a", bad).is_err(), "{bad}");
        }
        assert!(root.join("instances/a/secret.png").exists());
        delete(&paths, "a", "one.png").unwrap();
        assert!(list(&paths, "a").unwrap().is_empty());
        let _ = fs::remove_dir_all(root);
    }
}
