//! Opens links in the system browser. The page never opens one by itself: it asks here, and Rust
//! decides. Only `https` (port 443), no credentials in the URL, and a host the launcher knows. Any
//! other valid https host needs a native confirmation dialog (shown by Rust, not the page) with the
//! full address. The configured Litoral server may use its own scheme and port.

use reqwest::Url;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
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

/// A URL that passed the hard rules. `known` = its host is on the allowlist (no dialog needed).
#[derive(Debug)]
struct Checked {
    url: Url,
    host: String,
    known: bool,
}

/// Same scheme, host and port as the configured Litoral server (the one `server_base` returns).
fn is_litoral_origin(parsed: &Url, litoral: Option<&Url>) -> bool {
    litoral.is_some_and(|l| {
        l.scheme() == parsed.scheme()
            && l.host_str().map(str::to_ascii_lowercase) == parsed.host_str().map(str::to_ascii_lowercase)
            && l.port_or_known_default() == parsed.port_or_known_default()
    })
}

/// Hard rules, valid even for links the player confirms. `litoral` is the configured Litoral server.
fn check(url: &str, litoral: Option<&Url>) -> Result<Checked, String> {
    let invalid = |why: &str| format!("external_url_invalid: {why}");
    if url.len() > MAX_URL {
        return Err(invalid("too long"));
    }
    let parsed = Url::parse(url.trim()).map_err(|_| invalid("not a URL"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(invalid("credentials in the URL"));
    }
    let own = is_litoral_origin(&parsed, litoral);
    if own {
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(invalid("only https links are opened"));
        }
    } else {
        if parsed.scheme() != "https" {
            return Err(invalid("only https links are opened"));
        }
        if parsed.port().is_some_and(|p| p != 443) {
            return Err(invalid("unusual port"));
        }
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| invalid("no host"))?;
    let known = own || host_allowed(&host, litoral.and_then(|l| l.host_str()));
    Ok(Checked { url: parsed, host, known })
}

/// Opens `url` in the browser. A host outside the allowlist is opened only if the player accepts a
/// native dialog that shows the full address. Errors: `external_url_invalid: ...`,
/// `external_host_blocked: <host>` (also when the dialog cannot be shown), `external_cancelled`,
/// `external_open_failed: ...`.
#[tauri::command]
pub async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let base = launcher_core::report::server_base();
    let litoral = Url::parse(&base).ok();
    let checked = check(&url, litoral.as_ref())?;
    if !checked.known {
        let text = crate::servers::say(
            &app,
            format!("Open this link in your browser?\n\n{}", checked.url),
            format!("¿Abrir este enlace en tu navegador?\n\n{}", checked.url),
        );
        let open = crate::servers::say(&app, "Open", "Abrir");
        let cancel = crate::servers::say(&app, "Cancel", "Cancelar");
        let dialog = app.clone();
        let host = checked.host.clone();
        let accepted = tauri::async_runtime::spawn_blocking(move || {
            dialog.dialog().message(text).title("Litoral Launcher").buttons(MessageDialogButtons::OkCancelCustom(open, cancel)).blocking_show()
        })
        .await
        .map_err(|_| format!("external_host_blocked: {host}"))?;
        if !accepted {
            return Err("external_cancelled: cancelled".into());
        }
    }
    app.opener().open_url(checked.url.as_str(), None::<&str>).map_err(|e| format!("external_open_failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(u: &str) -> bool {
        check(u, None).is_ok_and(|c| c.known)
    }

    fn lit(u: &str) -> Url {
        Url::parse(u).unwrap()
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
    fn other_schemes_are_refused() {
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
            assert!(check(u, None).unwrap_err().starts_with("external_url_invalid"), "{u}");
        }
    }

    #[test]
    fn credentials_are_refused() {
        assert!(check("https://user:pass@www.curseforge.com/", None).is_err());
        assert!(check("https://www.curseforge.com@evil.tld/", None).is_err());
        assert!(check("https://user@modrinth.com/", None).is_err());
    }

    #[test]
    fn look_alike_hosts_are_not_known_so_they_need_the_dialog() {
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
            assert!(!check(u, None).unwrap().known, "{u}");
        }
    }

    #[test]
    fn hard_rules_hold_for_every_host() {
        assert!(check("https://xn--curseforge-9ya.com/", None).map_or(true, |c| !c.known));
        assert!(check("https://www.curseforge.com:8443/", None).unwrap_err().starts_with("external_url_invalid"));
        assert!(check("https://example.org:80/", None).is_err());
        assert!(check("http://example.org/", None).is_err());
        assert!(check("https://u:p@example.org/", None).is_err());
        let long = format!("https://www.curseforge.com/{}", "a".repeat(MAX_URL));
        assert!(check(&long, None).unwrap_err().starts_with("external_url_invalid"));
        let prefix = "https://www.curseforge.com/";
        let edge = format!("{prefix}{}", "a".repeat(MAX_URL - prefix.len()));
        assert_eq!(edge.len(), MAX_URL);
        assert!(ok(&edge));
    }

    #[test]
    fn an_unknown_https_host_is_valid_but_not_known() {
        let c = check("https://news.example.org/post?id=1", None).unwrap();
        assert!(!c.known);
        assert_eq!(c.host, "news.example.org");
    }

    #[test]
    fn the_configured_litoral_server_is_allowed_with_its_own_scheme_and_port() {
        let l = lit("http://my.litoral.example:8787");
        assert!(check("http://my.litoral.example:8787/i/abc", Some(&l)).unwrap().known);
        assert!(check("http://my.litoral.example:9999/i/abc", Some(&l)).is_err());
        assert!(check("http://my.litoral.example/i/abc", Some(&l)).is_err());
        assert!(check("http://other.example:8787/i/abc", Some(&l)).is_err());
        let s = lit("https://my.litoral.example");
        assert!(check("https://my.litoral.example/i/abc", Some(&s)).unwrap().known);
        assert!(check("http://my.litoral.example/i/abc", Some(&s)).is_err());
    }
}
