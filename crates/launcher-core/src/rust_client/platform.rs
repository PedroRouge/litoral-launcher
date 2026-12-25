//! What differs between the systems the Rust client runs on: which build of the catalog this computer
//! takes, whether there is a graphical session, which family of distribution this is, and the
//! variables an AppImage leaks into everything it starts.
//!
//! Everything here is a pure function over strings and paths, so it is tested on any system; the
//! callers read the real environment.

use std::path::Path;

use serde::Serialize;

/// The systems that have a build of the client. Anything else is `Unsupported`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    WindowsX86_64,
    LinuxX86_64,
    Unsupported,
}

impl Platform {
    /// `os` and `arch` as `std::env::consts` spells them.
    pub fn of(os: &str, arch: &str) -> Self {
        match (os, arch) {
            ("windows", "x86_64") => Platform::WindowsX86_64,
            ("linux", "x86_64") => Platform::LinuxX86_64,
            _ => Platform::Unsupported,
        }
    }

    pub fn detect() -> Self {
        Self::of(std::env::consts::OS, std::env::consts::ARCH)
    }

    /// The name of the build in the release and the catalog (`windows-x86_64`).
    pub fn key(self) -> Option<&'static str> {
        match self {
            Platform::WindowsX86_64 => Some("windows-x86_64"),
            Platform::LinuxX86_64 => Some("linux-x86_64"),
            Platform::Unsupported => None,
        }
    }

    pub fn is_linux(self) -> bool {
        self == Platform::LinuxX86_64
    }
}

/// The graphical session a Linux program would open its window in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Session {
    Wayland,
    X11,
    None,
}

impl Session {
    pub fn as_str(self) -> &'static str {
        match self {
            Session::Wayland => "wayland",
            Session::X11 => "x11",
            Session::None => "none",
        }
    }
}

/// Wayland when `WAYLAND_DISPLAY` is set (it is what the window library tries first), else X11 when
/// `DISPLAY` is, else none. `get` reads one variable.
pub fn session_kind(get: &dyn Fn(&str) -> Option<String>) -> Session {
    let set = |k: &str| get(k).is_some_and(|v| !v.trim().is_empty());
    if set("WAYLAND_DISPLAY") {
        Session::Wayland
    } else if set("DISPLAY") {
        Session::X11
    } else {
        Session::None
    }
}

/// The session of this process.
pub fn current_session() -> Session {
    session_kind(&|k| std::env::var(k).ok())
}

/// The family of package manager of a distribution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DistroFamily {
    Debian,
    Fedora,
    Suse,
    Arch,
    Other,
}

impl DistroFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            DistroFamily::Debian => "debian",
            DistroFamily::Fedora => "fedora",
            DistroFamily::Suse => "suse",
            DistroFamily::Arch => "arch",
            DistroFamily::Other => "other",
        }
    }
}

/// The fields of `/etc/os-release` that matter here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OsRelease {
    pub id: String,
    pub id_like: Vec<String>,
    pub version_id: String,
}

pub fn parse_os_release(text: &str) -> OsRelease {
    let mut out = OsRelease::default();
    for line in text.lines() {
        let Some((key, value)) = line.trim().split_once('=') else { continue };
        let value = value.trim().trim_matches(|c| c == '"' || c == '\'').to_ascii_lowercase();
        match key.trim() {
            "ID" => out.id = value,
            "ID_LIKE" => out.id_like = value.split_whitespace().map(str::to_string).collect(),
            "VERSION_ID" => out.version_id = value,
            _ => {}
        }
    }
    out
}

fn family_of(id: &str) -> Option<DistroFamily> {
    Some(match id {
        "debian" | "ubuntu" | "linuxmint" | "pop" | "elementary" | "zorin" | "kali" | "raspbian" | "neon" | "mx" | "devuan" | "parrot" => {
            DistroFamily::Debian
        }
        "fedora" | "rhel" | "centos" | "rocky" | "almalinux" | "ol" | "nobara" | "bazzite" | "amzn" => DistroFamily::Fedora,
        "sles" | "sled" | "suse" => DistroFamily::Suse,
        id if id.starts_with("opensuse") => DistroFamily::Suse,
        "arch" | "manjaro" | "endeavouros" | "garuda" | "cachyos" | "steamos" | "artix" | "arcolinux" => DistroFamily::Arch,
        _ => return None,
    })
}

/// `ID` first, then each word of `ID_LIKE` (Mint says `ubuntu debian`).
pub fn distro_family(rel: &OsRelease) -> DistroFamily {
    family_of(&rel.id)
        .or_else(|| rel.id_like.iter().find_map(|l| family_of(l)))
        .unwrap_or(DistroFamily::Other)
}

/// `ubuntu 22.04`: what a report says about the distribution (empty when it is not known).
pub fn distro_label(rel: &OsRelease) -> String {
    let clean = |s: &str| s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')).take(24).collect::<String>();
    [clean(&rel.id), clean(&rel.version_id)].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" ")
}

/// `/etc/os-release` of this computer (Linux only).
pub fn read_os_release() -> OsRelease {
    if !cfg!(target_os = "linux") {
        return OsRelease::default();
    }
    ["/etc/os-release", "/usr/lib/os-release"]
        .iter()
        .find_map(|p| std::fs::read_to_string(p).ok())
        .map(|t| parse_os_release(&t))
        .unwrap_or_default()
}

/// What to do to the environment of the client before it starts.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EnvPlan {
    pub remove: Vec<String>,
    pub set: Vec<(String, String)>,
}

/// Names (or prefixes, ending in `*`) an AppImage exports for its own program and that mean nothing,
/// or something wrong, for another one.
const APPIMAGE_ONLY: &[&str] = &[
    "APPDIR",
    "APPIMAGE",
    "APPIMAGE_*",
    "ARGV0",
    "OWD",
    "GTK_*",
    "GDK_*",
    "GIO_*",
    "GSETTINGS_SCHEMA_DIR",
    "WEBKIT_*",
    "PYTHON*",
    "PERL*",
    "QT_PLUGIN_PATH",
    "GST_PLUGIN_*",
];

/// Lists of paths: the entries inside the AppImage are dropped, the user's own stay.
const PATH_LISTS: &[&str] = &["LD_LIBRARY_PATH", "LD_PRELOAD", "PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"];

fn matches_name(name: &str, pattern: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => name == pattern,
    }
}

fn inside(entry: &str, appdir: &str) -> bool {
    let entry = entry.trim_end_matches('/');
    // The mount an AppImage unpacks to, even when `APPDIR` itself did not reach this process.
    if entry.starts_with("/tmp/.mount_") {
        return true;
    }
    let dir = appdir.trim_end_matches('/');
    !dir.is_empty() && (entry == dir || entry.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/')))
}

/// The environment a client started from this process should have, given the variables of this
/// process (`vars`) and the folder of the client (where its own libraries are).
///
/// Inside an AppImage the launcher's own libraries (webkit, gtk, wayland) are in `LD_LIBRARY_PATH` and
/// friends, and a child that inherits them can load an incompatible `libwayland` or `libGL`: those
/// variables are cleaned. The display and sound variables of the session (`DISPLAY`,
/// `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `PULSE_*`, `PIPEWIRE_*`, `VK_*`, `MESA_*`...) are never touched,
/// and neither is anything outside an AppImage, except that the folder of the client goes first in
/// `LD_LIBRARY_PATH` so the library that ships next to it is found.
pub fn sanitize_env(vars: &[(String, String)], client_dir: Option<&Path>) -> EnvPlan {
    let get = |k: &str| vars.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    let appdir = get("APPDIR").unwrap_or_default();
    let in_appimage = get("APPIMAGE").is_some_and(|v| !v.is_empty()) || !appdir.is_empty();
    let mut plan = EnvPlan::default();
    let mut library_path = get("LD_LIBRARY_PATH").map(str::to_string);

    if in_appimage {
        for (name, _) in vars {
            if PATH_LISTS.contains(&name.as_str()) {
                continue;
            }
            if APPIMAGE_ONLY.iter().any(|p| matches_name(name, p)) {
                plan.remove.push(name.clone());
            }
        }
        for list in PATH_LISTS {
            let Some(value) = get(list) else { continue };
            let sep: &[char] = if *list == "LD_PRELOAD" { &[':', ' '] } else { &[':'] };
            let entries: Vec<&str> = value.split(sep).filter(|e| !e.is_empty()).collect();
            let kept: Vec<&str> = entries.iter().copied().filter(|e| !inside(e, appdir)).collect();
            if kept.len() == entries.len() {
                continue;
            }
            let joined = kept.join(if *list == "LD_PRELOAD" { " " } else { ":" });
            if kept.is_empty() {
                plan.remove.push((*list).to_string());
            } else {
                plan.set.push(((*list).to_string(), joined.clone()));
            }
            if *list == "LD_LIBRARY_PATH" {
                library_path = (!kept.is_empty()).then_some(joined);
            }
        }
    }

    if let Some(dir) = client_dir.and_then(|d| d.to_str()).filter(|d| !d.is_empty() && !d.contains(':')) {
        let current = library_path.unwrap_or_default();
        if !current.split(':').any(|e| e == dir) {
            let value = if current.is_empty() { dir.to_string() } else { format!("{dir}:{current}") };
            plan.remove.retain(|n| n != "LD_LIBRARY_PATH");
            plan.set.retain(|(n, _)| n != "LD_LIBRARY_PATH");
            plan.set.push(("LD_LIBRARY_PATH".to_string(), value));
        }
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn vars(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn the_platform_names_the_build_of_the_catalog() {
        assert_eq!(Platform::of("windows", "x86_64").key(), Some("windows-x86_64"));
        assert_eq!(Platform::of("linux", "x86_64").key(), Some("linux-x86_64"));
        for (os, arch) in [("linux", "aarch64"), ("macos", "aarch64"), ("windows", "aarch64"), ("freebsd", "x86_64")] {
            assert_eq!(Platform::of(os, arch), Platform::Unsupported, "{os} {arch}");
            assert_eq!(Platform::of(os, arch).key(), None);
        }
        assert!(Platform::of("linux", "x86_64").is_linux() && !Platform::of("windows", "x86_64").is_linux());
    }

    #[test]
    fn the_session_is_wayland_x11_or_none() {
        let with = |list: &'static [(&'static str, &'static str)]| {
            move |k: &str| list.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())
        };
        assert_eq!(session_kind(&with(&[("WAYLAND_DISPLAY", "wayland-0"), ("DISPLAY", ":0")])), Session::Wayland);
        assert_eq!(session_kind(&with(&[("DISPLAY", ":0")])), Session::X11);
        assert_eq!(session_kind(&with(&[("DISPLAY", " "), ("WAYLAND_DISPLAY", "")])), Session::None);
        assert_eq!(session_kind(&with(&[])), Session::None);
        assert_eq!(Session::Wayland.as_str(), "wayland");
    }

    const UBUNTU: &str = "PRETTY_NAME=\"Ubuntu 22.04.4 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"22.04\"\nID=ubuntu\nID_LIKE=debian\n";
    const DEBIAN: &str = "PRETTY_NAME=\"Debian GNU/Linux 12 (bookworm)\"\nVERSION_ID=\"12\"\nID=debian\n";
    const FEDORA: &str = "NAME=\"Fedora Linux\"\nVERSION_ID=40\nID=fedora\n";
    const SUSE: &str = "NAME=\"openSUSE Tumbleweed\"\nID=\"opensuse-tumbleweed\"\nID_LIKE=\"opensuse suse\"\n";
    const ARCH: &str = "NAME=\"Arch Linux\"\nID=arch\n";
    const MINT: &str = "NAME=\"Linux Mint\"\nVERSION_ID=\"21.3\"\nID=linuxmint\nID_LIKE=\"ubuntu debian\"\n";
    const STEAMOS: &str = "NAME=\"SteamOS\"\nID=steamos\nID_LIKE=arch\nVERSION_ID=3.5.19\n";
    const NIXOS: &str = "NAME=NixOS\nID=nixos\nVERSION_ID=\"24.05\"\n";

    #[test]
    fn the_family_of_a_distribution_comes_from_os_release() {
        for (text, family) in [
            (UBUNTU, DistroFamily::Debian),
            (DEBIAN, DistroFamily::Debian),
            (FEDORA, DistroFamily::Fedora),
            (SUSE, DistroFamily::Suse),
            (ARCH, DistroFamily::Arch),
            (MINT, DistroFamily::Debian),
            (STEAMOS, DistroFamily::Arch),
            (NIXOS, DistroFamily::Other),
            ("", DistroFamily::Other),
            ("garbage without equals", DistroFamily::Other),
        ] {
            assert_eq!(distro_family(&parse_os_release(text)), family, "{text}");
        }
        assert_eq!(distro_family(&parse_os_release("ID=cooldistro\nID_LIKE=\"rhel centos fedora\"")), DistroFamily::Fedora, "unknown id, known cousin");
        assert_eq!(distro_family(&parse_os_release(UBUNTU)).as_str(), "debian");
    }

    #[test]
    fn the_report_names_the_distribution_in_a_few_safe_characters() {
        assert_eq!(distro_label(&parse_os_release(UBUNTU)), "ubuntu 22.04");
        assert_eq!(distro_label(&parse_os_release(ARCH)), "arch");
        assert_eq!(distro_label(&parse_os_release("")), "");
        assert_eq!(distro_label(&parse_os_release("ID=\"we ird/../x\"\nVERSION_ID=1;2")), "weird..x 12");
    }

    #[test]
    fn nothing_changes_outside_an_appimage_but_the_folder_of_the_client_is_found() {
        let v = vars(&[
            ("PATH", "/usr/bin:/bin"),
            ("LD_LIBRARY_PATH", "/opt/mine/lib"),
            ("GTK_THEME", "Adwaita"),
            ("PYTHONPATH", "/home/u/py"),
            ("DISPLAY", ":0"),
        ]);
        let plan = sanitize_env(&v, Some(&PathBuf::from("/home/u/.local/share/litoral-launcher/runtimes/rust/c/v1/litoral-rust-client")));
        assert!(plan.remove.is_empty(), "{plan:?}");
        assert_eq!(
            plan.set,
            [("LD_LIBRARY_PATH".to_string(), "/home/u/.local/share/litoral-launcher/runtimes/rust/c/v1/litoral-rust-client:/opt/mine/lib".to_string())]
        );
        assert!(sanitize_env(&v, None).set.is_empty() && sanitize_env(&v, None).remove.is_empty());
    }

    #[test]
    fn an_appimage_does_not_leak_its_libraries_into_the_client() {
        let v = vars(&[
            ("APPIMAGE", "/home/u/Downloads/Litoral_Launcher.AppImage"),
            ("APPDIR", "/tmp/.mount_LitoraAbc123"),
            ("ARGV0", "AppRun"),
            ("OWD", "/home/u"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_LitoraAbc123/usr/lib:/tmp/.mount_LitoraAbc123/usr/lib/x86_64-linux-gnu:/opt/mine/lib"),
            ("LD_PRELOAD", "/tmp/.mount_LitoraAbc123/usr/lib/libfoo.so"),
            ("PATH", "/tmp/.mount_LitoraAbc123/usr/bin:/usr/local/bin:/usr/bin"),
            ("XDG_DATA_DIRS", "/tmp/.mount_LitoraAbc123/usr/share:/usr/share"),
            ("GTK_PATH", "/tmp/.mount_LitoraAbc123/usr/lib/gtk-3.0"),
            ("GDK_PIXBUF_MODULE_FILE", "/tmp/.mount_x/loaders.cache"),
            ("GIO_EXTRA_MODULES", "/tmp/.mount_x/gio"),
            ("GSETTINGS_SCHEMA_DIR", "/tmp/.mount_x/schemas"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ("PYTHONHOME", "/tmp/.mount_x/usr"),
            ("PERL5LIB", "/tmp/.mount_x/perl"),
            ("DISPLAY", ":0"),
            ("WAYLAND_DISPLAY", "wayland-0"),
            ("XDG_RUNTIME_DIR", "/run/user/1000"),
            ("PULSE_SERVER", "unix:/run/user/1000/pulse/native"),
            ("VK_ICD_FILENAMES", "/usr/share/vulkan/icd.d/x.json"),
            ("MESA_LOADER_DRIVER_OVERRIDE", "zink"),
            ("LITORAL_ACCESS_TOKEN", "tok"),
        ]);
        let plan = sanitize_env(&v, Some(&PathBuf::from("/data/client")));
        for gone in ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "LD_PRELOAD", "GTK_PATH", "GDK_PIXBUF_MODULE_FILE", "GIO_EXTRA_MODULES", "GSETTINGS_SCHEMA_DIR", "WEBKIT_DISABLE_COMPOSITING_MODE", "PYTHONHOME", "PERL5LIB"] {
            assert!(plan.remove.contains(&gone.to_string()), "{gone} stays: {plan:?}");
        }
        for kept in ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "PULSE_SERVER", "VK_ICD_FILENAMES", "MESA_LOADER_DRIVER_OVERRIDE", "LITORAL_ACCESS_TOKEN"] {
            assert!(!plan.remove.contains(&kept.to_string()) && !plan.set.iter().any(|(n, _)| n == kept), "{kept} was touched");
        }
        let set = |n: &str| plan.set.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        assert_eq!(set("LD_LIBRARY_PATH"), Some("/data/client:/opt/mine/lib"), "the user's entry stays, the AppImage's go");
        assert_eq!(set("PATH"), Some("/usr/local/bin:/usr/bin"));
        assert_eq!(set("XDG_DATA_DIRS"), Some("/usr/share"));
        assert!(!plan.remove.contains(&"PATH".to_string()));
    }

    #[test]
    fn a_list_made_only_of_appimage_entries_disappears() {
        let v = vars(&[("APPDIR", "/tmp/.mount_a"), ("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib")]);
        let plan = sanitize_env(&v, None);
        assert!(plan.remove.contains(&"LD_LIBRARY_PATH".to_string()), "{plan:?}");
        // The mount is recognised even when APPDIR did not arrive, and a lookalike folder is not one.
        let v = vars(&[("APPIMAGE", "/x.AppImage"), ("LD_LIBRARY_PATH", "/tmp/.mount_zzz/lib:/tmp/mountain/lib")]);
        assert_eq!(sanitize_env(&v, None).set, [("LD_LIBRARY_PATH".to_string(), "/tmp/mountain/lib".to_string())]);
        let v = vars(&[("APPDIR", "/opt/app"), ("PATH", "/opt/application/bin:/opt/app/bin")]);
        assert_eq!(sanitize_env(&v, None).set, [("PATH".to_string(), "/opt/application/bin".to_string())]);
    }

    #[test]
    fn the_folder_of_the_client_is_not_added_twice_nor_when_it_is_odd() {
        let v = vars(&[("LD_LIBRARY_PATH", "/data/client:/lib")]);
        assert!(sanitize_env(&v, Some(&PathBuf::from("/data/client"))).set.is_empty());
        assert!(sanitize_env(&[], Some(&PathBuf::from("/data/with:colon"))).set.is_empty());
        assert_eq!(sanitize_env(&[], Some(&PathBuf::from("/data/client"))).set, [("LD_LIBRARY_PATH".to_string(), "/data/client".to_string())]);
    }
}
