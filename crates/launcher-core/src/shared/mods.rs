//! Mods travel as identifiers whenever a catalog knows the file; only the player's own jars are
//! uploaded. A CurseForge author who blocks third-party downloads is respected: such a jar is
//! never uploaded, the friend is told to download it by hand.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::curseforge::DOWNLOAD_HOSTS;
use crate::download::{sha1_file, DownloadTask, Tracker};
use crate::error::{Error, Result};
use crate::LauncherCore;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct ModRef {
    pub p: String,
    pub sha1: String,
    /// `modrinth` or `curseforge`.
    pub source: String,
    pub project: String,
    pub file: String,
    pub name: String,
}

/// CurseForge identifies files by MurmurHash2 of the bytes without whitespace.
pub(super) fn fingerprint(data: &[u8]) -> u32 {
    const M: u32 = 0x5bd1_e995;
    let keep = |b: &&u8| !matches!(**b, 9 | 10 | 13 | 32);
    let len = data.iter().filter(keep).count() as u32;
    let mut h = 1u32 ^ len;
    let (mut k, mut bits) = (0u32, 0u32);
    for &b in data.iter().filter(keep) {
        k |= u32::from(b) << bits;
        bits += 8;
        if bits == 32 {
            let mut x = k.wrapping_mul(M);
            x ^= x >> 24;
            h = h.wrapping_mul(M) ^ x.wrapping_mul(M);
            (k, bits) = (0, 0);
        }
    }
    if bits > 0 {
        h = (h ^ k).wrapping_mul(M);
    }
    h ^= h >> 13;
    h = h.wrapping_mul(M);
    h ^ (h >> 15)
}

impl LauncherCore {
    /// Splits jars into catalog references and the player's own files.
    pub(super) async fn classify_jars(&self, jars: &[(String, PathBuf)]) -> Result<(Vec<ModRef>, Vec<(String, PathBuf)>)> {
        let mut hashed = Vec::with_capacity(jars.len());
        for (rel, path) in jars {
            let path = path.clone();
            let print = super::blocking({
                let path = path.clone();
                move || Ok(fingerprint(&std::fs::read(path)?))
            })
            .await?;
            hashed.push((rel.clone(), path.clone(), sha1_file(&path).await?, print));
        }
        if hashed.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        let found = self.mr_versions_by_sha1(&hashed.iter().map(|h| h.2.clone()).collect::<Vec<_>>()).await;
        let unknown: Vec<u32> = hashed.iter().filter(|h| !found.contains_key(&h.2)).map(|h| h.3).collect();
        // Without this answer a blocked mod could be uploaded as the player's own, so it must succeed.
        let cf = if unknown.is_empty() {
            Vec::new()
        } else {
            self.curseforge().fingerprint_matches(&unknown).await.map_err(|e| Error::auth("mods_unchecked", format!("the mods could not be checked with CurseForge, try again later ({e})")))?
        };
        let (mut refs, mut own) = (Vec::new(), Vec::new());
        for (rel, path, sha1, print) in hashed {
            let name = rel.trim_start_matches("mods/").to_string();
            let modrinth = found.get(&sha1).and_then(|v| Some((v["project_id"].as_str()?.to_string(), v["id"].as_str()?.to_string())));
            if let Some((project, file)) = modrinth {
                refs.push(ModRef { p: rel, sha1, source: "modrinth".into(), project, file, name });
            } else if let Some(&(_, project, file)) = cf.iter().find(|m| m.0 == print) {
                refs.push(ModRef { p: rel, sha1, source: "curseforge".into(), project: project.to_string(), file: file.to_string(), name });
            } else {
                own.push((rel, path));
            }
        }
        Ok((refs, own))
    }

    /// Downloads a referenced mod to `dest` from its own catalog. `false` when it cannot be
    /// downloaded by a launcher (blocked by its author, or gone).
    pub(super) async fn fetch_mod(&self, m: &ModRef, dest: &Path) -> Result<bool> {
        let url = match m.source.as_str() {
            "modrinth" => {
                if !m.file.bytes().all(|b| b.is_ascii_alphanumeric()) {
                    return Err(Error::Invalid("bad mod id".into()));
                }
                let v = self.mr_get(&format!("/version/{}", m.file)).await?;
                let url = v["files"].as_array().into_iter().flatten().find(|f| f["hashes"]["sha1"] == m.sha1.as_str()).and_then(|f| f["url"].as_str());
                match url {
                    Some(u) if u.starts_with("https://cdn.modrinth.com/") || u.starts_with(&self.modrinth_base) => u.to_string(),
                    _ => return Ok(false),
                }
            }
            _ => {
                let id = |s: &str| s.parse::<u32>().map_err(|_| Error::Invalid("bad mod id".into()));
                let file = self.curseforge().get_file(id(&m.project)?, id(&m.file)?).await?;
                let Some(url) = file.download_url else { return Ok(false) };
                self.curseforge().check_cdn(&url, DOWNLOAD_HOSTS)?;
                url
            }
        };
        let task = DownloadTask { url, path: dest.to_path_buf(), sha1: Some(m.sha1.clone()), size: None };
        self.downloader.download_all(vec![task], Tracker::new("mods", None)).await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn fingerprint_ignores_whitespace() {
        assert_eq!(super::fingerprint(b"ab cd\nef"), super::fingerprint(b"abcdef"));
        assert_ne!(super::fingerprint(b"abcdef"), super::fingerprint(b"abcdeg"));
    }
}
