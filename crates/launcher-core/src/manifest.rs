use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::download::Downloader;
use crate::error::{Error, Result};
use crate::paths::Paths;
use crate::util::write_atomic;

pub const VERSION_MANIFEST_URL: &str =
    "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json";

// ---------- version manifest ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub sha1: Option<String>,
    #[serde(rename = "releaseTime", default)]
    pub release_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Latest {
    pub release: String,
    pub snapshot: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionManifest {
    pub latest: Latest,
    pub versions: Vec<VersionEntry>,
}

/// Network first (refreshing the cache); falls back to the cached copy offline.
pub async fn fetch_manifest(dl: &Downloader, paths: &Paths) -> Result<VersionManifest> {
    match dl.fetch_bytes(VERSION_MANIFEST_URL).await {
        Ok(bytes) => {
            let parsed: VersionManifest = serde_json::from_slice(&bytes)?;
            if let Err(e) = write_atomic(&paths.manifest_cache(), &bytes).await {
                tracing::warn!("could not cache version manifest: {e}");
            }
            Ok(parsed)
        }
        Err(net_err) => match tokio::fs::read(paths.manifest_cache()).await {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(_) => Err(net_err),
        },
    }
}

/// Max `inheritsFrom` depth (loader -> vanilla is 1; leave headroom).
const MAX_INHERIT_DEPTH: u8 = 4;

/// Fully resolved version: loader JSONs are merged over their `inheritsFrom` parent.
/// Vanilla ids are fetched (and cached) on demand; loader ids must already be on disk.
pub async fn load_version(dl: &Downloader, paths: &Paths, version_id: &str) -> Result<VersionJson> {
    load_chain(dl.clone(), paths.clone(), version_id.to_string(), 0).await
}

fn load_chain(
    dl: Downloader,
    paths: Paths,
    id: String,
    depth: u8,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<VersionJson>> + Send>> {
    Box::pin(async move {
        if depth > MAX_INHERIT_DEPTH {
            return Err(Error::Invalid(format!("inheritsFrom chain too deep at {id}")));
        }
        let raw = read_raw(&dl, &paths, &id).await?;
        let parent = match raw.inherits_from.clone() {
            Some(pid) => Some(load_chain(dl.clone(), paths.clone(), pid, depth + 1).await?),
            None => None,
        };
        resolve(raw, parent)
    })
}

async fn read_raw(dl: &Downloader, paths: &Paths, version_id: &str) -> Result<RawVersion> {
    let json_path = paths.version_json(version_id)?;
    if let Ok(bytes) = tokio::fs::read(&json_path).await {
        if let Ok(v) = serde_json::from_slice::<RawVersion>(&bytes) {
            return Ok(v);
        }
    }
    let manifest = fetch_manifest(dl, paths).await?;
    let entry = manifest
        .versions
        .iter()
        .find(|v| v.id == version_id)
        .ok_or_else(|| Error::NotFound(format!("version {version_id} (loader versions need prepare first)")))?;
    dl.download_file(&entry.url, &json_path, entry.sha1.as_deref(), None).await?;
    let bytes = tokio::fs::read(&json_path).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Merge a child version over its parent (or validate a standalone one).
/// libraries: child first, then parent's, deduplicated by group:artifact[:classifier]
/// (child wins). arguments: parent then child. mainClass: child. assetIndex/assets/
/// downloads: parent. javaVersion: child if present.
pub fn resolve(child: RawVersion, parent: Option<VersionJson>) -> Result<VersionJson> {
    let missing = |what: &str| Error::Invalid(format!("version {} has no {what}", child.id));
    match parent {
        None => Ok(VersionJson {
            main_class: child.main_class.clone().ok_or_else(|| missing("mainClass"))?,
            minecraft_arguments: child.minecraft_arguments.clone(),
            arguments: child.arguments.clone(),
            asset_index: child.asset_index.clone().ok_or_else(|| missing("assetIndex"))?,
            assets: child.assets.clone(),
            downloads: child.downloads.clone().ok_or_else(|| missing("downloads"))?,
            java_version: child.java_version.clone(),
            libraries: dedupe_libraries(child.libraries.clone()),
            kind: child.kind.clone(),
            base_id: child.id.clone(),
            id: child.id,
        }),
        Some(p) => {
            let arguments = match (p.arguments, child.arguments) {
                (None, None) => None,
                (Some(a), None) | (None, Some(a)) => Some(a),
                (Some(mut a), Some(b)) => {
                    a.game.extend(b.game);
                    a.jvm.extend(b.jvm);
                    Some(a)
                }
            };
            let mut libs = child.libraries;
            libs.extend(p.libraries);
            Ok(VersionJson {
                main_class: child.main_class.unwrap_or(p.main_class),
                minecraft_arguments: child.minecraft_arguments.or(p.minecraft_arguments),
                arguments,
                asset_index: child.asset_index.unwrap_or(p.asset_index),
                assets: child.assets.or(p.assets),
                downloads: child.downloads.unwrap_or(p.downloads),
                java_version: child.java_version.or(p.java_version),
                libraries: dedupe_libraries(libs),
                kind: if child.kind.is_empty() { p.kind } else { child.kind },
                base_id: p.base_id,
                id: child.id,
            })
        }
    }
}

/// Keep the first library per group:artifact[:classifier]. Natives keep distinct
/// classifiers (lwjgl-natives-windows vs -linux) so they never shadow each other.
pub fn dedupe_libraries(libs: Vec<Library>) -> Vec<Library> {
    let mut seen = std::collections::HashSet::new();
    libs.into_iter().filter(|l| seen.insert(l.dedupe_key())).collect()
}

// ---------- version json ----------

/// Version JSON exactly as on disk (loader JSONs omit most fields).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawVersion {
    pub id: String,
    #[serde(default)]
    pub inherits_from: Option<String>,
    #[serde(default)]
    pub main_class: Option<String>,
    #[serde(default)]
    pub minecraft_arguments: Option<String>,
    #[serde(default)]
    pub arguments: Option<Arguments>,
    #[serde(default)]
    pub asset_index: Option<AssetIndexRef>,
    #[serde(default)]
    pub assets: Option<String>,
    #[serde(default)]
    pub downloads: Option<VersionDownloads>,
    #[serde(default)]
    pub java_version: Option<JavaVersion>,
    #[serde(default)]
    pub libraries: Vec<Library>,
    #[serde(rename = "type", default)]
    pub kind: String,
}

/// Resolved (merged) version used to prepare and launch.
#[derive(Debug, Clone)]
pub struct VersionJson {
    pub id: String,
    /// Id of the vanilla version whose client jar goes on the classpath.
    pub base_id: String,
    pub main_class: String,
    pub minecraft_arguments: Option<String>,
    pub arguments: Option<Arguments>,
    pub asset_index: AssetIndexRef,
    pub assets: Option<String>,
    pub downloads: VersionDownloads,
    pub java_version: Option<JavaVersion>,
    pub libraries: Vec<Library>,
    pub kind: String,
}

impl VersionJson {
    pub fn required_java_major(&self) -> u32 {
        self.java_version.as_ref().map(|j| j.major_version).unwrap_or(8)
    }
    pub fn java_component(&self) -> Option<&str> {
        self.java_version
            .as_ref()
            .map(|j| j.component.as_str())
            .filter(|c| !c.is_empty())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaVersion {
    #[serde(default)]
    pub component: String,
    pub major_version: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VersionDownloads {
    pub client: FileRef,
    /// Absent for very old versions and snapshots without a dedicated server.
    #[serde(default)]
    pub server: Option<FileRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileRef {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub sha1: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub url: String,
}

/// A downloadable library file with its location under `libraries/`.
/// Empty `url` = produced locally by a loader installer (must already exist).
#[derive(Debug, Clone)]
pub struct LibFile {
    pub path: String,
    pub url: String,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AssetIndexRef {
    pub id: String,
    pub sha1: String,
    pub size: u64,
    pub url: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Arguments {
    #[serde(default)]
    pub game: Vec<ArgValue>,
    #[serde(default)]
    pub jvm: Vec<ArgValue>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ArgValue {
    Plain(String),
    Conditional {
        #[serde(default)]
        rules: Vec<Rule>,
        value: OneOrMany,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum OneOrMany {
    One(String),
    Many(Vec<String>),
}

impl OneOrMany {
    pub fn items(&self) -> Vec<&str> {
        match self {
            OneOrMany::One(s) => vec![s.as_str()],
            OneOrMany::Many(v) => v.iter().map(String::as_str).collect(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rule {
    pub action: String,
    #[serde(default)]
    pub os: Option<OsRule>,
    #[serde(default)]
    pub features: HashMap<String, bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OsRule {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Library {
    pub name: String,
    #[serde(default)]
    pub downloads: Option<LibDownloads>,
    #[serde(default)]
    pub rules: Vec<Rule>,
    #[serde(default)]
    pub natives: HashMap<String, String>,
    #[serde(default)]
    pub extract: Option<Extract>,
    /// Maven base url (Fabric-style libraries without `downloads`).
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub sha1: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LibDownloads {
    #[serde(default)]
    pub artifact: Option<FileRef>,
    #[serde(default)]
    pub classifiers: HashMap<String, FileRef>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Extract {
    #[serde(default)]
    pub exclude: Vec<String>,
}

const DEFAULT_MAVEN: &str = "https://libraries.minecraft.net/";

/// `group:artifact:version[:classifier][@ext]` -> `g/a/v/a-v[-c].ext`.
pub fn maven_path(name: &str) -> Option<String> {
    let (coords, ext) = match name.split_once('@') {
        Some((c, e)) => (c, e),
        None => (name, "jar"),
    };
    let mut it = coords.split(':');
    let group = it.next()?;
    let artifact = it.next()?;
    let version = it.next()?;
    let classifier = it.next();
    if group.is_empty() || artifact.is_empty() || version.is_empty() || it.next().is_some() {
        return None;
    }
    let file = match classifier {
        Some(c) => format!("{artifact}-{version}-{c}.{ext}"),
        None => format!("{artifact}-{version}.{ext}"),
    };
    Some(format!("{}/{artifact}/{version}/{file}", group.replace('.', "/")))
}

fn non_empty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

fn lib_file(f: &FileRef, fallback_path: Option<String>) -> Option<LibFile> {
    Some(LibFile {
        path: f.path.clone().filter(|p| !p.is_empty()).or(fallback_path)?,
        url: f.url.clone(),
        sha1: non_empty(&f.sha1),
        size: (f.size > 0).then_some(f.size),
    })
}

impl Library {
    pub fn applicable(&self) -> bool {
        rules_allow(&self.rules)
    }

    /// group:artifact[:classifier], ignoring version (the dedupe key).
    pub fn dedupe_key(&self) -> String {
        let coords = self.name.split('@').next().unwrap_or(&self.name);
        let mut it = coords.split(':');
        let (g, a) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        let _version = it.next();
        match it.next() {
            Some(c) => format!("{g}:{a}:{c}"),
            None => format!("{g}:{a}"),
        }
    }

    /// Jar that goes on the classpath.
    pub fn artifact(&self) -> Option<LibFile> {
        match &self.downloads {
            Some(d) => lib_file(d.artifact.as_ref()?, maven_path(&self.name)),
            None => {
                let path = maven_path(&self.name)?;
                let base = self.url.as_deref().filter(|u| !u.is_empty()).unwrap_or(DEFAULT_MAVEN);
                let sep = if base.ends_with('/') { "" } else { "/" };
                Some(LibFile {
                    url: format!("{base}{sep}{path}"),
                    path,
                    sha1: self.sha1.clone().filter(|s| !s.is_empty()),
                    size: self.size.filter(|s| *s > 0),
                })
            }
        }
    }

    /// Legacy classifier jar holding native libraries to extract.
    pub fn native_file(&self) -> Option<LibFile> {
        let key = self.natives.get(os_name())?.replace("${arch}", arch_bits());
        lib_file(self.downloads.as_ref()?.classifiers.get(&key)?, None)
    }

    pub fn extract_excludes(&self) -> Vec<String> {
        self.extract.as_ref().map(|e| e.exclude.clone()).unwrap_or_default()
    }
}

// ---------- rules ----------

pub fn os_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "osx"
    } else {
        "linux"
    }
}

fn os_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_pointer_width = "32") {
        "x86"
    } else {
        "x86_64"
    }
}

fn arch_bits() -> &'static str {
    if cfg!(target_pointer_width = "64") {
        "64"
    } else {
        "32"
    }
}

/// Mojang rule semantics: no rules = allowed; otherwise the last matching rule wins.
/// No optional launcher features (demo, custom resolution, quick play) are enabled.
pub fn rules_allow(rules: &[Rule]) -> bool {
    if rules.is_empty() {
        return true;
    }
    let mut allowed = false;
    for r in rules {
        if rule_matches(r) {
            allowed = r.action == "allow";
        }
    }
    allowed
}

fn rule_matches(r: &Rule) -> bool {
    if let Some(os) = &r.os {
        if let Some(name) = &os.name {
            if name != os_name() {
                return false;
            }
        }
        if let Some(arch) = &os.arch {
            if arch != os_arch() {
                return false;
            }
        }
    }
    // A feature rule matches only if every required feature value is `false`
    // (we enable none).
    r.features.values().all(|v| !*v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(action: &str, os: Option<&str>) -> Rule {
        Rule {
            action: action.into(),
            os: os.map(|n| OsRule {
                name: Some(n.into()),
                arch: None,
                version: None,
            }),
            features: HashMap::new(),
        }
    }

    #[test]
    fn rules_semantics() {
        assert!(rules_allow(&[]));
        // allow all, disallow current os => denied
        assert!(!rules_allow(&[rule("allow", None), rule("disallow", Some(os_name()))]));
        // allow only on a different os => denied
        assert!(!rules_allow(&[rule("allow", Some("nonexistent-os"))]));
        assert!(rules_allow(&[rule("allow", Some(os_name()))]));
    }

    #[test]
    fn feature_rules_never_match_when_enabled() {
        let mut r = rule("allow", None);
        r.features.insert("is_demo_user".into(), true);
        assert!(!rules_allow(&[r]));
    }

    #[test]
    fn parses_modern_args() {
        let j = r#"{"id":"x","mainClass":"m","assetIndex":{"id":"1","sha1":"a","size":1,"url":"u"},
          "downloads":{"client":{"sha1":"a","size":1,"url":"u"}},
          "arguments":{"game":["--a",{"rules":[{"action":"allow","features":{"is_demo_user":true}}],"value":"--demo"}],
          "jvm":[{"rules":[{"action":"allow","os":{"name":"windows"}}],"value":["-Dx=1","-Dy=2"]},"-cp","${classpath}"]},
          "javaVersion":{"component":"java-runtime-delta","majorVersion":21},"libraries":[]}"#;
        let raw: RawVersion = serde_json::from_str(j).expect("parse");
        let v = resolve(raw, None).expect("resolve");
        assert_eq!(v.required_java_major(), 21);
        assert_eq!(v.arguments.expect("args").jvm.len(), 3);
    }

    fn raw(j: &str) -> RawVersion {
        serde_json::from_str(j).expect("raw version")
    }

    const PARENT: &str = r#"{"id":"1.21.1","type":"release","mainClass":"net.minecraft.client.main.Main",
      "assetIndex":{"id":"17","sha1":"a","size":1,"url":"u"},"assets":"17",
      "downloads":{"client":{"sha1":"a","size":1,"url":"u"}},
      "arguments":{"game":["--username","${auth_player_name}"],"jvm":["-cp","${classpath}"]},
      "javaVersion":{"component":"java-runtime-delta","majorVersion":21},
      "libraries":[{"name":"org.ow2.asm:asm:9.3"},{"name":"org.lwjgl:lwjgl:3.3.3"},
                   {"name":"org.lwjgl:lwjgl:3.3.3:natives-windows"}]}"#;

    const CHILD: &str = r#"{"id":"neoforge-21.1.172","inheritsFrom":"1.21.1","type":"release",
      "mainClass":"cpw.mods.bootstraplauncher.BootstrapLauncher",
      "arguments":{"game":["--launchTarget","forgeclient"],"jvm":["-DlibraryDirectory=${library_directory}"]},
      "libraries":[{"name":"org.ow2.asm:asm:9.7"},{"name":"net.neoforged:neoforge:21.1.172:universal"}]}"#;

    #[test]
    fn merges_inherits_from() {
        let parent = resolve(raw(PARENT), None).expect("parent");
        assert_eq!(parent.base_id, "1.21.1");
        let v = resolve(raw(CHILD), Some(parent)).expect("merge");
        assert_eq!(v.id, "neoforge-21.1.172");
        assert_eq!(v.base_id, "1.21.1");
        assert_eq!(v.main_class, "cpw.mods.bootstraplauncher.BootstrapLauncher");
        assert_eq!(v.asset_index.id, "17");
        assert_eq!(v.required_java_major(), 21);
        let a = v.arguments.expect("args");
        assert_eq!(a.jvm.len(), 3);
        assert_eq!(a.game.len(), 4);
        // parent args first, child args appended
        assert!(matches!(&a.jvm[0], ArgValue::Plain(s) if s == "-cp"));
        // asm deduped, child (9.7) wins; natives classifier kept distinct
        let names: Vec<&str> = v.libraries.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names.iter().filter(|n| n.starts_with("org.ow2.asm:asm:")).count(), 1);
        assert!(names.contains(&"org.ow2.asm:asm:9.7"));
        assert!(names.contains(&"org.lwjgl:lwjgl:3.3.3"));
        assert!(names.contains(&"org.lwjgl:lwjgl:3.3.3:natives-windows"));
        assert_eq!(names.len(), 4);
    }

    #[test]
    fn child_java_version_overrides() {
        let parent = resolve(raw(PARENT), None).expect("parent");
        let mut child = raw(CHILD);
        child.java_version = Some(JavaVersion { component: String::new(), major_version: 25 });
        let v = resolve(child, Some(parent)).expect("merge");
        assert_eq!(v.required_java_major(), 25);
    }

    #[test]
    fn standalone_requires_fields() {
        assert!(resolve(raw(CHILD), None).is_err());
    }

    #[test]
    fn maven_paths_and_urls() {
        assert_eq!(
            maven_path("net.fabricmc:fabric-loader:0.16.10").as_deref(),
            Some("net/fabricmc/fabric-loader/0.16.10/fabric-loader-0.16.10.jar")
        );
        assert_eq!(
            maven_path("org.lwjgl:lwjgl:3.3.3:natives-linux").as_deref(),
            Some("org/lwjgl/lwjgl/3.3.3/lwjgl-3.3.3-natives-linux.jar")
        );
        assert_eq!(
            maven_path("a.b:c:1.0@zip").as_deref(),
            Some("a/b/c/1.0/c-1.0.zip")
        );
        assert_eq!(maven_path("broken"), None);
        let lib: Library = serde_json::from_str(
            r#"{"name":"net.fabricmc:intermediary:1.21.1","url":"https://maven.fabricmc.net/"}"#,
        )
        .expect("lib");
        let f = lib.artifact().expect("artifact");
        assert_eq!(f.url, "https://maven.fabricmc.net/net/fabricmc/intermediary/1.21.1/intermediary-1.21.1.jar");
    }
}
