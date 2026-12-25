//! Removes what identifies the player or lets someone into their accounts from text that is about to
//! leave the PC: tokens, keys, tunnel secrets and addresses, IPs, account names and ids, and the
//! Windows user name inside paths.

use std::collections::BTreeSet;
use std::net::Ipv6Addr;
use std::sync::LazyLock;

use regex::{Captures, Regex};

fn re(pattern: &str) -> Regex {
    // Every pattern is a literal of this module and is exercised by the tests.
    Regex::new(pattern).expect("valid built-in pattern")
}

static USER_PATH: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)((?:\b[a-z]:|file:/+[a-z]:)?[\\/]+(?:users|documents and settings|home)(?:[\\/]|%5c)+)[^\\/"'\r\n<>|:;,)\]]+"#)
});
/// Anything after one of these names is a secret, whatever it looks like.
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)((?:--(?:accesstoken|uuid|xuid|clientid|username|session)[\s=,]+)|(?:(?:token|secret(?:[_\-]?key)?|passw(?:or)?d|api[_\-]?key|authorization|cookie|session(?:[_\-]?id)?|credential|management-server-secret)["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?))([^\s"',;&}\]]+)"#)
});
static SESSION: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\(Session ID is [^)]*\)"));
/// Linux places that name a person or are random per run: the runtime folder of the session, the
/// mount of an AppImage, drives mounted under the user's name, and the shares of WSL.
static RUN_USER: LazyLock<Regex> = LazyLock::new(|| re(r"(/run/user/)\d+"));
static APPIMAGE_MOUNT: LazyLock<Regex> = LazyLock::new(|| re(r"/tmp/\.mount_[A-Za-z0-9]+"));
static MEDIA_USER: LazyLock<Regex> =
    LazyLock::new(|| re(r#"((?:/run)?/media/)[^/\s\\"'<>|:;,)\]]+(?:/[^/\s\\"'<>|:;,)\]]+)?"#));
static WSL_SHARE: LazyLock<Regex> =
    LazyLock::new(|| re(r#"(?i)(\\\\wsl(?:\$|\.localhost)[\\/]+)[^\\/\s"'<>|:;,)\]]+"#));
static BEARER: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b(bearer|agent-key)\s+[a-z0-9._\-+/=]{8,}"));
static JWT: LazyLock<Regex> = LazyLock::new(|| re(r"eyJ[A-Za-z0-9_\-]{6,}(?:\.[A-Za-z0-9_\-]+)*"));
/// CurseForge keys.
static BCRYPT: LazyLock<Regex> = LazyLock::new(|| re(r"\$2[aby]\$\d\d\$[A-Za-z0-9./]{20,}"));
static UUID: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"));
static LONG_HEX: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b[0-9a-f]{32,}\b"));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}\b"));
static TUNNEL_HOST: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)\b[a-z0-9.\-]+\.(?:playit\.gg|ply\.gg|joinmc\.link|trycloudflare\.com|ngrok\.io|ngrok-free\.app|workers\.dev)(?::\d+)?")
});
static HOST_PORT: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)\b(?:[a-z0-9\-]+\.)+([a-z]{2,}):\d{2,5}\b"));
static CONNECTING: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(connecting to )[^\s,]+(, *\d+)"));
static IPV4: LazyLock<Regex> = LazyLock::new(|| re(r"(?:\d{1,3}\.){3}\d{1,3}"));
static IPV6: LazyLock<Regex> = LazyLock::new(|| re(r"[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?:%\w+)?"));
static CHAT: LazyLock<Regex> = LazyLock::new(|| re(r"(\]: (?:\[Not Secure\] )?)<[^>]{1,32}>.*"));
static NAMED: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"Setting user: (\w{2,16})",
        r"UUID of player (\w{2,16}) is",
        r"(?m)\]: (\w{2,16}) (?:joined the game|left the game|lost connection)",
        r"(?m)\]: (\w{2,16})\[/[^\]]*\] logged in",
        r"(?m)\]: (?:\[Not Secure\] )?<(\w{2,16})>",
        r"Signed in as (\w{2,16})",
    ]
    .into_iter()
    .map(re)
    .collect()
});

static DISCORD: LazyLock<Regex> = LazyLock::new(|| {
    re(r"discord(?:app)?\.com/api/webhooks/\d+/[\w\-]+|\b[MNO][A-Za-z0-9_\-]{23,}\.[\w\-]{6}\.[\w\-]{27,}")
});
static ASSIGNED: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)(?:token|secret|passw(?:or)?d|api[_\-]?key|webhook)[\w\-]*["']?\s*[:=]\s*["']?([A-Za-z0-9_\-.+/=:]{8,})"#)
});
static PUBLIC_IP: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)(?:ip|address|host)["']?\s*[:=]\s*["']?((?:\d{1,3}\.){3}\d{1,3})"#)
});

/// Whether a config file looks like it carries a key, a password or a public address, so it must
/// not be uploaded at all.
pub fn holds_secret(text: &str) -> bool {
    let private = |ip: &str| ip.starts_with("0.") || ip.starts_with("127.") || ip.starts_with("10.") || ip.starts_with("192.168.");
    DISCORD.is_match(text)
        || JWT.is_match(text)
        || BCRYPT.is_match(text)
        || text.contains("sb_secret_")
        || text.contains("PRIVATE KEY-----")
        // A number or a plain word is a setting ("tokenCount = 20000000"), not a key.
        || ASSIGNED.captures_iter(text).any(|c| c[1].chars().any(|x| x.is_ascii_digit()) && c[1].chars().any(char::is_alphabetic))
        || PUBLIC_IP.captures_iter(text).any(|c| !private(&c[1]))
}

#[derive(Debug, Default, Clone)]
pub struct Redactor {
    names: BTreeSet<String>,
}

impl Redactor {
    pub fn new(names: impl IntoIterator<Item = String>) -> Self {
        let mut r = Self::default();
        for n in names {
            r.add(&n);
        }
        r
    }

    /// Knows the Windows user and computer names, plus `extra` (account and player names).
    pub fn from_env(extra: impl IntoIterator<Item = String>) -> Self {
        let env = ["USERNAME", "USER", "LOGNAME", "COMPUTERNAME", "USERDOMAIN", "HOSTNAME"].into_iter().filter_map(|k| std::env::var(k).ok());
        let home = dirs::home_dir().and_then(|h| h.file_name().map(|n| n.to_string_lossy().into_owned()));
        Self::new(env.chain(home).chain(extra))
    }

    /// Adds a name to remove everywhere (the computer's name, an instance).
    pub fn add_name(&mut self, name: &str) {
        self.add(name);
    }

    fn add(&mut self, name: &str) {
        let name = name.trim();
        // Shorter words would blank out half of a log.
        if name.chars().count() >= 3 && !["root", "home", "users", "server", "minecraft"].contains(&name.to_lowercase().as_str()) {
            self.names.insert(name.to_string());
        }
    }

    /// Picks up the player names a log mentions, so they are removed everywhere.
    pub fn learn(&mut self, text: &str) {
        for pattern in NAMED.iter() {
            let found: Vec<String> = pattern.captures_iter(text).map(|c| c[1].to_string()).collect();
            for n in found {
                self.add(&n);
            }
        }
    }

    /// Only user paths and known names: for file names and mod lists, where versions look like IPs.
    pub fn names_only(&self, text: &str) -> String {
        let mut out = USER_PATH.replace_all(text, "${1}<user>").into_owned();
        out = RUN_USER.replace_all(&out, "${1}<user>").into_owned();
        out = APPIMAGE_MOUNT.replace_all(&out, "/tmp/.mount_<appimage>").into_owned();
        out = MEDIA_USER.replace_all(&out, "${1}<user>").into_owned();
        out = WSL_SHARE.replace_all(&out, "${1}<user>").into_owned();
        // Longest first, so "Ana Maria" goes before "Ana".
        let mut names: Vec<&String> = self.names.iter().collect();
        names.sort_by_key(|n| std::cmp::Reverse(n.len()));
        for n in names {
            let pattern = format!(r"(?i)(^|[^\p{{L}}\p{{N}}]){}($|[^\p{{L}}\p{{N}}])", regex::escape(n));
            let Ok(word) = Regex::new(&pattern) else { continue };
            // Twice: neighbours share a separator.
            for _ in 0..2 {
                out = word.replace_all(&out, "${1}<name>${2}").into_owned();
            }
        }
        out
    }

    pub fn text(&self, text: &str) -> String {
        let out = CHAT.replace_all(text, "${1}<chat message removed>");
        let out = SESSION.replace_all(&out, "(Session ID is <secret>)");
        let out = SECRET.replace_all(&out, "${1}<secret>");
        let out = BEARER.replace_all(&out, "${1} <secret>");
        let out = JWT.replace_all(&out, "<secret>");
        let out = BCRYPT.replace_all(&out, "<secret>");
        let out = EMAIL.replace_all(&out, "<email>");
        let out = UUID.replace_all(&out, "<id>");
        let out = LONG_HEX.replace_all(&out, "<hex>");
        let out = TUNNEL_HOST.replace_all(&out, "<address>");
        let out = CONNECTING.replace_all(&out, "${1}<address>${2}");
        let out = HOST_PORT.replace_all(&out, |c: &Captures| {
            // `Minecraft.java:123` in a stack trace is not an address.
            if ["java", "kt", "scala", "groovy", "json", "jar"].contains(&c[1].to_ascii_lowercase().as_str()) {
                c[0].to_string()
            } else {
                "<address>".to_string()
            }
        });
        let out = redact_ips(&out);
        self.names_only(&out)
    }
}

fn redact_ips(text: &str) -> String {
    let glued = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '.');
    let out = IPV4.replace_all(text, |c: &Captures| {
        let Some(m) = c.get(0) else { return String::new() };
        let before = text[..m.start()].chars().next_back();
        let mut after = text[m.end()..].chars();
        let (next, then) = (after.next(), after.next());
        // `jei-19.21.0.247.jar` is a version, not an address.
        let version = before.is_some_and(glued)
            || next.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+'))
            || (next == Some('.') && then.is_some_and(|c| c.is_ascii_alphanumeric()));
        let valid = m.as_str().split('.').all(|p| p.parse::<u8>().is_ok());
        if valid && !version { "<ip>".to_string() } else { m.as_str().to_string() }
    });
    IPV6.replace_all(&out, |c: &Captures| {
        let Some(m) = c.get(0) else { return String::new() };
        let edge = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
        let address = m.as_str().split('%').next().unwrap_or_default();
        let real = address.len() > 2
            && address.parse::<Ipv6Addr>().is_ok()
            && !edge(out[..m.start()].chars().next_back())
            && !edge(out[m.end()..].chars().next());
        if real { "<ip>".to_string() } else { m.as_str().to_string() }
    })
    .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clean(text: &str) -> String {
        let mut r = Redactor::new(["pedro".to_string(), "DESKTOP-ABC123".to_string()]);
        r.learn(text);
        r.text(text)
    }

    #[test]
    fn tokens_keys_and_tunnel_secrets_go_away() {
        let cases = [
            ("--accessToken abc123def456 --version 1.21", "abc123def456"),
            ("[--username, x, --accessToken, zzz999secret]", "zzz999secret"),
            ("(Session ID is token:s3cr3t:0f0f)", "s3cr3t"),
            ("Authorization: Bearer qwertyuiop123456", "qwertyuiop123456"),
            ("secret_key = \"9f8e7d6c5b4a\"", "9f8e7d6c5b4a"),
            ("rcon.password=hunter2x", "hunter2x"),
            ("{\"refresh_token\":\"rt_AAAA1111\"}", "rt_AAAA1111"),
            ("x-api-key: $2a$10$abcdefghijklmnopqrstuv.wxyz012345", "abcdefghijklmnop"),
            ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part here", "eyJzdWIiOiIxIn0"),
            ("agent-key 0123456789abcdef0123456789abcdef", "0123456789abcdef"),
            ("mail someone@example.com now", "someone@example.com"),
            ("uuid 123e4567-e89b-12d3-a456-426614174000", "426614174000"),
        ];
        for (input, secret) in cases {
            let out = clean(input);
            assert!(!out.contains(secret), "{input:?} -> {out:?}");
        }
    }

    #[test]
    fn addresses_go_away_but_versions_and_stack_traces_stay() {
        let cases = [
            ("Connecting to mc.example.com, 25565", "example.com"),
            ("Starting on /192.168.1.34:25565", "192.168.1.34"),
            ("public address 45.12.9.200.", "45.12.9.200"),
            ("share at cool-name.joinmc.link", "cool-name"),
            ("tunnel play.example.net:40123 open", "play.example.net"),
            ("peer [2800:810:4a0:1::5]:25565", "2800:810"),
            ("local fe80::1ff:fe23:4567:890a%12", "fe80"),
        ];
        for (input, address) in cases {
            let out = clean(input);
            assert!(!out.contains(address), "{input:?} -> {out:?}");
        }
        for keep in [
            "jei-1.21.1-neoforge-19.21.0.247.jar",
            "NeoForge 21.1.77 and Java 21.0.4",
            "at net.minecraft.client.Minecraft.run(Minecraft.java:123)",
            "[12:34:56] [main/INFO]: Foo::bar",
        ] {
            assert_eq!(clean(keep), keep);
        }
    }

    #[test]
    fn windows_user_and_player_names_go_away() {
        let out = clean(
            "C:\\Users\\Pedro Gomez\\AppData\\Roaming\\LitoralLauncher\n\
             file:/C:/Users/otra/mods/a.jar /home/juan/x\n\
             C:\\\\Users\\\\escaped\\\\x\n\
             on DESKTOP-ABC123 by pedro\n\
             [12:00:00] [Render thread/INFO]: Setting user: Capitan_77\n\
             [12:00:01] [Server thread/INFO]: Friend99 joined the game\n\
             [12:00:02] [Server thread/INFO]: <Friend99> my password is banana\n\
             Capitan_77 again",
        );
        for gone in ["Pedro", "Gomez", "otra", "juan", "escaped", "DESKTOP", "Capitan_77", "Friend99", "banana"] {
            assert!(!out.contains(gone), "{gone} in {out}");
        }
        assert!(out.contains("AppData\\Roaming\\LitoralLauncher"), "{out}");
    }

    #[test]
    fn linux_paths_and_the_machine_go_away() {
        let mut r = Redactor::new(["lapto-de-ana".to_string(), "ana".to_string()]);
        r.add_name("workstation7");
        let out = r.text(
            "cwd /home/ana/.local/share/litoral-launcher/x\n\
             /var/home/ana/Games /root/.cache\n\
             socket /run/user/1000/wayland-0 and /run/user/1000/pulse/native\n\
             lib /tmp/.mount_LitoraAbc123/usr/lib/libwebkit.so\n\
             disk /run/media/ana/USB-STICK/mc and /media/ana/DATA/x\n\
             wsl \\\\wsl$\\Ubuntu\\home\\ana\\x and \\\\wsl.localhost\\Debian\\tmp\n\
             host lapto-de-ana and workstation7 as ana",
        );
        for gone in ["ana/", "1000", "LitoraAbc123", "USB-STICK", "DATA", "lapto-de-ana", "workstation7", "Ubuntu", "Debian", " ana"] {
            assert!(!out.contains(gone), "{gone} in {out}");
        }
        assert!(out.contains("/root/.cache") && out.contains("libwebkit.so"), "{out}");
        assert!(!holds_secret(&out), "{out}");
    }
}
