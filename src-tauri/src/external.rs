//! Opens links in the system browser. The page never opens one by itself: it asks here, and Rust
//! decides. Only `https`, no credentials in the URL, and a host the launcher knows, unless the
//! player confirmed a link in a dialog that shows the full address (news links come from the server).

use reqwest::Url;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

const MAX_URL: usize = 2048;

/// Domains the launcher links to. A host matches when it is equal or a subdomain (`www.curseforge.com`).
const SUFFIXES: &[&str] = &[
    "curseforge.com",
    "modrinth.com",
    "github.com",
    "githubusercontent.com",
    "aka.ms",
    "microsoft.com",
    "instagram.com",
    "vexy.host",
    "vulkan.org",
];

/// Hosts that match only exactly (a whole `workers.dev` is not ours).
const EXACT: &[&str] = &["litoral-launcher-api.pedrorouge2022.workers.dev"];

fn host_matches(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.'))
}

fn host_allowed(host: &str, litoral_host: Option<&str>) -> bool {
    EXACT.contains(&host) || litoral_host.is_some_and(|h| h == host) || SUFFIXES.iter().any(|d| host_matches(host, d))
}

/// Checks a URL asked by the page. `litoral_host` is the host of the configured Litoral server.
fn check(url: &str, confirmed: bool, litoral_host: Option<&str>) -> Result<Url, String> {
    let invalid = |why: &str| format!("external_url_invalid: {why}");
    if url.len() > MAX_URL {
        return Err(invalid("too long"));
    }
    let parsed = Url::parse(url.trim()).map_err(|_| invalid("not a URL"))?;
    if parsed.scheme() != "https" {
        return Err(invalid("only https links are opened"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(invalid("credentials in the URL"));
    }
    if parsed.port().is_some_and(|p| p != 443) {
        return Err(invalid("unusual port"));
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| invalid("no host"))?;
    if !confirmed && !host_allowed(&host, litoral_host) {
        return Err(format!("external_host_blocked: {host}"));
    }
    Ok(parsed)
}

/// Opens `url` in the browser. `confirmed` is true only when the player saw the address in a dialog and agreed.
/// Errors: `external_url_invalid: ...`, `external_host_blocked: <host>`, `external_open_failed: ...`.
#[tauri::command]
pub fn open_external(app: AppHandle, url: String, confirmed: Option<bool>) -> Result<(), String> {
    let base = launcher_core::report::server_base();
    let litoral = Url::parse(&base).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
    let parsed = check(&url, confirmed.unwrap_or(false), litoral.as_deref())?;
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| format!("external_open_failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(u: &str) -> bool {
        check(u, false, None).is_ok()
    }

    #[test]
    fn known_https_links_open() {
        assert!(ok("https://www.curseforge.com/minecraft/mc-mods/jei"));
        assert!(ok("https://curseforge.com/"));
        assert!(ok("https://console.curseforge.com/"));
        assert!(ok("https://modrinth.com/mod/sodium"));
        assert!(ok("https://aka.ms/MinecraftEULA"));
        assert!(ok("https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist"));
        assert!(ok("https://www.vulkan.org/tools#vulkan-gpu-resources"));
        assert!(ok("https://github.com/PedroRouge/litoral-launcher/blob/main/docs/LINUX.md"));
        assert!(ok("https://litoralabs.vexy.host/"));
        assert!(ok("https://litoral-launcher-api.pedrorouge2022.workers.dev/i/abc"));
        assert!(ok("https://www.CurseForge.com./x"));
        assert!(ok("https://www.curseforge.com:443/x"));
    }

    #[test]
    fn other_schemes_are_refused_even_confirmed() {
        for u in [
            "http://www.curseforge.com/",
            "file:///C:/Windows/notepad.exe",
            "javascript:alert(1)",
            "data:text/html,hi",
            "ms-msdt:/id",
            "steam://run/1",
            "//www.curseforge.com",
            "not a url",
            "",
        ] {
            assert!(check(u, false, None).unwrap_err().starts_with("external_url_invalid"), "{u}");
            assert!(check(u, true, None).unwrap_err().starts_with("external_url_invalid"), "{u}");
        }
    }

    #[test]
    fn credentials_are_refused() {
        assert!(check("https://user:pass@www.curseforge.com/", false, None).is_err());
        assert!(check("https://www.curseforge.com@evil.tld/", false, None).is_err());
        assert!(check("https://user@modrinth.com/", true, None).is_err());
    }

    #[test]
    fn look_alike_hosts_are_blocked() {
        for u in [
            "https://curseforge.com.evil.tld/",
            "https://evilcurseforge.com/",
            "https://www.curseforge.com.evil.tld/",
            "https://xmodrinth.com/",
            "https://other.workers.dev/",
            "https://pedrorouge2022.workers.dev/",
            "https://127.0.0.1/",
            "https://[::1]/",
        ] {
            assert!(check(u, false, None).unwrap_err().starts_with("external_host_blocked"), "{u}");
        }
    }

    #[test]
    fn unusual_ports_are_refused() {
        assert!(check("https://www.curseforge.com:8443/", false, None).unwrap_err().starts_with("external_url_invalid"));
        assert!(check("https://example.org:80/", true, None).is_err());
    }

    #[test]
    fn long_urls_are_refused() {
        let long = format!("https://www.curseforge.com/{}", "a".repeat(MAX_URL));
        assert!(check(&long, false, None).unwrap_err().starts_with("external_url_invalid"));
        let prefix = "https://www.curseforge.com/";
        let edge = format!("{prefix}{}", "a".repeat(MAX_URL - prefix.len()));
        assert_eq!(edge.len(), MAX_URL);
        assert!(check(&edge, false, None).is_ok());
    }

    #[test]
    fn confirmed_allows_any_valid_https() {
        assert!(check("https://news.example.org/post?id=1", false, None).unwrap_err().starts_with("external_host_blocked: news.example.org"));
        assert!(check("https://news.example.org/post?id=1", true, None).is_ok());
    }

    #[test]
    fn the_configured_litoral_server_is_allowed() {
        assert!(check("https://my.litoral.example/i/abc", false, Some("my.litoral.example")).is_ok());
        assert!(check("https://other.example/i/abc", false, Some("my.litoral.example")).is_err());
    }

    #[test]
    fn punycode_look_alikes_are_blocked() {
        assert!(check("https://xn--curseforge-9ya.com/", false, None).is_err());
        assert!(check("https://curseforgé.com/", false, None).is_err());
    }
}
