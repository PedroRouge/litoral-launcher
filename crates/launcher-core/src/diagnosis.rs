//! Local rules that explain why the game or a server stopped, from its crash report, `latest.log` and
//! console. Nothing leaves the PC. The UI writes the explanation; this only says what happened.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Game,
    Server,
}

/// In the order they are reported: the first ones explain the others away.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Cause {
    Eula,
    PortInUse,
    WrongJava,
    MemoryTooHigh,
    OutOfMemory,
    DuplicateMods,
    ClientOnlyOnServer,
    MissingDependency,
    IncompatibleMods,
    MissingChannel,
    GraphicsDriver,
    CorruptFile,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub cause: Cause,
    /// Mod ids or file names involved, when the log names them.
    pub mods: Vec<String>,
    /// Mods asking for a missing one.
    pub required_by: Vec<String>,
    pub java_needed: Option<u32>,
    /// The lines that gave it away.
    pub evidence: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub findings: Vec<Finding>,
    /// Error lines to show when nothing is recognized.
    pub key_lines: Vec<String>,
}

fn re(pattern: &str) -> Regex {
    // Every pattern is a literal of this module and is exercised by the tests.
    Regex::new(pattern).expect("valid built-in pattern")
}

/// `(cause, only on a server, pattern)`
static SIGNS: LazyLock<Vec<(Cause, bool, Regex)>> = LazyLock::new(|| {
    use Cause::*;
    [
        (Eula, true, r"(?i)you need to agree to the EULA"),
        (PortInUse, true, r"(?i)FAILED TO BIND TO PORT|Address already in use|java\.net\.BindException"),
        (WrongJava, false, r"UnsupportedClassVersionError|compiled by a more recent version of the Java|Unsupported class file major version|ClassLoaders\$AppClassLoader cannot be cast to (?:class )?java\.net\.URLClassLoader|Unrecognized VM option|(?i:mod .* requires java \d+)"),
        (MemoryTooHigh, false, r"Could not reserve enough space|There is insufficient memory for the Java Runtime|Native memory allocation \(\w+\) failed|Invalid maximum heap size"),
        (OutOfMemory, false, r"java\.lang\.OutOfMemoryError|GC overhead limit exceeded"),
        (DuplicateMods, false, r"(?i)found duplicate mods|duplicate mods found|DuplicateModsFoundException|duplicate mod id|has duplicate mods"),
        (ClientOnlyOnServer, true, r"(?i)invalid dist DEDICATED_SERVER|in environment type SERVER|(?:NoClassDefFoundError|ClassNotFoundException):? net[/.]minecraft[/.]client"),
        (MissingDependency, false, r"(?i)missing or unsupported mandatory dependencies|which is missing|Currently, \S+ is not installed|Actual version: '\[MISSING\]'|MissingModsException"),
        (IncompatibleMods, false, r"(?i)incompatible mods? (?:found|set)|is incompatible with|but only the wrong version is present|mixin apply (?:for mod \S+ )?failed|MixinApplyError|MixinTransformerError"),
        (MissingChannel, false, r"(?i)channel of mod|mismatched mod channel|channel \S+ (?:is )?missing|missing (?:on|from) the (?:server|client)|server does not have the following mods|mod rejections|failed to synchronize registry data|unknown registry (?:entries|key)|incompatible (?:client|FML modded server)"),
        (GraphicsDriver, false, r"(?i)pixel format not accelerated|GLFW error 6554[0-9]|driver does not (?:appear to )?support OpenGL|(?:nvoglv64|atio6axx|atioglxx|ig\w*icd64|ig9icd)\.dll"),
        (CorruptFile, false, r"(?i)ZipException|zip END header not found|invalid or corrupt jarfile|error in opening zip file|MalformedJsonException|ParsingException|Unexpected end of ZLIB"),
    ]
    .into_iter()
    .map(|(c, s, p)| (c, s, re(p)))
    .collect()
});

static CHAT: LazyLock<Regex> = LazyLock::new(|| re(r"(?:\]: (?:\[Not Secure\] )?(?:<|\* |\[Server\] )|\[CHAT\])"));
static COLOR: LazyLock<Regex> = LazyLock::new(|| re("§."));
static CLASS_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"class file (?:major )?version (\d+)"));
static JAVA_ASKED: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)requires (?:version )?(?:java )?(\d+)(?: or \w+)?(?: of '?Java'?.*)?"));
static FORGE_DEP: LazyLock<Regex> =
    LazyLock::new(|| re(r"Mod ID: '([\w\-]+)', Requested by: '([\w\-]+)'.*Actual version: '([^']*)'"));
static NEO_REQUIRES: LazyLock<Regex> = LazyLock::new(|| re(r"\bMod ([\w\-]+) requires ([\w\-]+)"));
static NEO_ABSENT: LazyLock<Regex> = LazyLock::new(|| re(r"Currently, ([\w\-]+) is (not installed)?"));
static FABRIC_DEP: LazyLock<Regex> = LazyLock::new(|| {
    re(r"Mod '[^']*' \(([\w\-]+)\).* requires .*?of (?:mod )?(?:'[^']*' \()?([\w\-]+)\)?, (which is missing|but only the wrong version)")
});
static QUOTED_ID: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?:ModID: |Mod ID: '|Channel of mod "|Mod '[^']*' \(|from mod |for mod |-- MOD )([\w\-]+)"#)
});
static MIXIN_FILE: LazyLock<Regex> = LazyLock::new(|| re(r"\b([\w\-]+?)(?:[.\-](?:common|client|neoforge|forge|fabric))?\.mixins?\.json"));
static CHANNEL: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)channel '?([a-z][a-z0-9_\-]+):[\w/\-.]+"));
static FILE: LazyLock<Regex> = LazyLock::new(|| re(r"[\w\-+.\[\]]+\.(?:jar|toml|json5?)\b"));
static ERROR_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"Exception|Error\b|/ERROR\]|/FATAL\]|FATAL|Caused by|(?i:failed)"));

const IGNORED_IDS: [&str; 7] = ["minecraft", "forge", "neoforge", "java", "fabricloader", "quilt_loader", "fml"];

fn push(list: &mut Vec<String>, value: &str) {
    let value = value.trim_matches(['.', '-']);
    if !value.is_empty() && list.len() < 6 && !list.iter().any(|v| v == value) {
        list.push(value.to_string());
    }
}

fn clip(line: &str) -> String {
    line.trim().chars().take(300).collect()
}

/// Lines worth reading: no chat (a player could type an error message) and no color codes.
fn lines(text: &str) -> Vec<String> {
    text.lines().filter(|l| !CHAT.is_match(l)).map(|l| COLOR.replace_all(l, "").into_owned()).collect()
}

pub fn analyze(side: Side, crash: &str, log: &str, console: &str) -> Analysis {
    let mut all = lines(crash);
    all.extend(lines(log));
    all.extend(lines(console));
    let mut findings: Vec<Finding> = Vec::new();
    for (i, line) in all.iter().enumerate() {
        for (cause, server_only, pattern) in SIGNS.iter() {
            if (*server_only && side != Side::Server) || !pattern.is_match(line) {
                continue;
            }
            let at = findings.iter().position(|f| f.cause == *cause).unwrap_or_else(|| {
                findings.push(Finding { cause: *cause, mods: Vec::new(), required_by: Vec::new(), java_needed: None, evidence: Vec::new() });
                findings.len() - 1
            });
            let f = &mut findings[at];
            let shown = clip(line);
            if f.evidence.len() < 3 && !f.evidence.contains(&shown) {
                f.evidence.push(shown);
            }
            // The mod is often named a few lines around the message.
            let near = &all[i.saturating_sub(3)..all.len().min(i + 8)];
            details(f, line, near);
        }
    }
    dependencies(&all, &mut findings);
    findings.sort_by_key(|f| f.cause);
    findings.truncate(3);

    let source = if crash.trim().is_empty() { [lines(log), lines(console)].concat() } else { lines(crash) };
    let mut key_lines: Vec<String> = Vec::new();
    for line in source.iter().filter(|l| ERROR_LINE.is_match(l)) {
        let line = clip(line);
        if !key_lines.contains(&line) {
            key_lines.push(line);
        }
    }
    // A crash report starts with the cause; a log ends with it.
    if crash.trim().is_empty() {
        key_lines = key_lines.split_off(key_lines.len().saturating_sub(10));
    } else {
        key_lines.truncate(10);
    }
    Analysis { findings, key_lines }
}

fn details(f: &mut Finding, line: &str, near: &[String]) {
    use Cause::*;
    match f.cause {
        WrongJava => {
            let by_class = CLASS_VERSION.captures(line).and_then(|c| c[1].parse::<u32>().ok()).and_then(|v| v.checked_sub(44));
            let asked = JAVA_ASKED.captures(line).and_then(|c| c[1].parse::<u32>().ok());
            let legacy = line.contains("URLClassLoader").then_some(8);
            f.java_needed = f.java_needed.or(by_class).or(asked).or(legacy);
        }
        DuplicateMods | ClientOnlyOnServer | IncompatibleMods | MissingChannel | CorruptFile => {
            for l in near {
                for c in QUOTED_ID.captures_iter(l) {
                    if !IGNORED_IDS.contains(&&c[1]) {
                        push(&mut f.mods, &c[1]);
                    }
                }
            }
            if f.cause == IncompatibleMods {
                for c in MIXIN_FILE.captures_iter(line) {
                    push(&mut f.mods, &c[1]);
                }
            }
            if f.cause == MissingChannel {
                for c in CHANNEL.captures_iter(line) {
                    push(&mut f.mods, &c[1]);
                }
            }
            if matches!(f.cause, DuplicateMods | CorruptFile | ClientOnlyOnServer) {
                let wide = if f.cause == ClientOnlyOnServer { std::slice::from_ref(&near[0]) } else { near };
                for l in wide.iter().filter(|l| !l.trim_start().starts_with("at ")) {
                    for m in FILE.find_iter(l) {
                        if f.cause != ClientOnlyOnServer || m.as_str().ends_with(".jar") {
                            push(&mut f.mods, m.as_str());
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

/// Who is missing what, in the wording of each loader.
fn dependencies(all: &[String], findings: &mut Vec<Finding>) {
    let (mut missing, mut needing, mut wrong, mut java) = (Vec::new(), Vec::new(), Vec::new(), None);
    let mut last: Option<(String, String)> = None;
    for line in all {
        if let Some(c) = FORGE_DEP.captures(line) {
            if c[3].contains("MISSING") {
                push(&mut missing, &c[1]);
                push(&mut needing, &c[2]);
            } else {
                push(&mut wrong, &c[1]);
                push(&mut wrong, &c[2]);
            }
        }
        if let Some(c) = NEO_REQUIRES.captures(line) {
            last = Some((c[1].to_string(), c[2].to_string()));
        }
        if let (Some(c), Some((who, what))) = (NEO_ABSENT.captures(line), &last) {
            if c.get(2).is_some() {
                push(&mut missing, what);
                push(&mut needing, who);
            } else if what != "minecraft" && what != "java" {
                push(&mut wrong, who);
                push(&mut wrong, what);
            }
        }
        if let Some(c) = FABRIC_DEP.captures(line) {
            if &c[2] == "java" {
                java = JAVA_ASKED.captures(line).and_then(|m| m[1].parse::<u32>().ok()).or(java);
            } else if &c[3] == "which is missing" {
                push(&mut missing, &c[2]);
                push(&mut needing, &c[1]);
            } else {
                push(&mut wrong, &c[1]);
                push(&mut wrong, &c[2]);
            }
        }
    }
    let mut set = |cause: Cause, mods: Vec<String>, required_by: Vec<String>, java_needed: Option<u32>| {
        if let Some(f) = findings.iter_mut().find(|f| f.cause == cause) {
            f.java_needed = f.java_needed.or(java_needed);
            if !mods.is_empty() {
                f.mods = mods;
                f.required_by = required_by;
            }
        } else if !mods.is_empty() || java_needed.is_some() {
            findings.push(Finding { cause, mods, required_by, java_needed, evidence: Vec::new() });
        }
    };
    // With the missing names known, a generic "incompatible mods" headline adds nothing.
    let only_missing = !missing.is_empty() && wrong.is_empty();
    set(Cause::MissingDependency, missing, needing, None);
    set(Cause::IncompatibleMods, wrong, Vec::new(), None);
    if java.is_some() {
        set(Cause::WrongJava, Vec::new(), Vec::new(), java);
    }
    if only_missing {
        let headline = |l: &String| {
            let l = l.to_ascii_lowercase();
            l.contains("incompatible mods found") || l.contains("incompatible mod set")
        };
        findings.retain(|f| f.cause != Cause::IncompatibleMods || !f.evidence.iter().all(headline));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn first(side: Side, log: &str) -> Finding {
        let a = analyze(side, "", log, "");
        a.findings.into_iter().next().unwrap_or_else(|| panic!("nothing found in {log}"))
    }

    #[test]
    fn each_common_failure_is_recognized() {
        use Cause::*;
        let cases = [
            (Side::Game, "java.lang.OutOfMemoryError: Java heap space", OutOfMemory),
            (Side::Game, "Error occurred during initialization of VM\nCould not reserve enough space for 25165824KB object heap", MemoryTooHigh),
            (Side::Game, "java.lang.UnsupportedClassVersionError: x has been compiled by a more recent version of the Java Runtime (class file version 65.0)", WrongJava),
            (Side::Game, "org.lwjgl.LWJGLException: Pixel format not accelerated", GraphicsDriver),
            (Side::Server, "[12:00:00] [Server thread/WARN]: **** FAILED TO BIND TO PORT!", PortInUse),
            (Side::Server, "[12:00:00] [main/INFO]: You need to agree to the EULA in order to run the server.", Eula),
            (Side::Game, "java.util.zip.ZipException: zip END header not found\n\tat mods/create-1.0.jar", CorruptFile),
            (Side::Game, "[x] [main/ERROR]: Found duplicate mods:\n\tMod ID: 'jei' from mod files: jei-1.jar, jei-2.jar", DuplicateMods),
            (Side::Server, "java.lang.RuntimeException: Attempted to load class net/minecraft/client/gui/screens/Screen for invalid dist DEDICATED_SERVER", ClientOnlyOnServer),
            (Side::Game, "Disconnected: Channel of mod \"create\" failed to connect", MissingChannel),
            (Side::Game, "org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError: Mixin apply failed iris.mixins.json:Foo", IncompatibleMods),
        ];
        for (side, log, cause) in cases {
            assert_eq!(first(side, log).cause, cause, "{log}");
        }
    }

    #[test]
    fn names_the_mods_and_the_java_involved() {
        let forge = first(Side::Game, "Missing or unsupported mandatory dependencies:\n\tMod ID: 'curios', Requested by: 'artifacts', Expected range: '[9,)', Actual version: '[MISSING]'");
        assert_eq!((forge.cause, forge.mods, forge.required_by), (Cause::MissingDependency, vec!["curios".to_string()], vec!["artifacts".to_string()]));
        let neo = first(Side::Game, "\t- Mod §eiris§r requires §3sodium§r 0.6 or above\n\t  Currently, §3sodium§r is not installed");
        assert_eq!((neo.cause, neo.mods), (Cause::MissingDependency, vec!["sodium".to_string()]));
        let fabric = analyze(Side::Game, "", "Incompatible mods found!\n - Mod 'Sodium Extra' (sodium-extra) 0.5 requires any version of 'Sodium' (sodium), which is missing!", "");
        assert_eq!(fabric.findings.len(), 1, "{fabric:?}");
        assert_eq!(fabric.findings[0].mods, ["sodium"]);
        let java = first(Side::Game, "compiled by a more recent version of the Java Runtime (class file version 65.0), this version only recognizes up to 61.0");
        assert_eq!(java.java_needed, Some(21));
        let dup = first(Side::Game, "Found duplicate mods:\n\tMod ID: 'jei' from mod files: jei-1.jar, jei-2.jar");
        assert!(dup.mods.contains(&"jei".to_string()) && dup.mods.contains(&"jei-2.jar".to_string()), "{dup:?}");
    }

    #[test]
    fn chat_cannot_fake_a_cause_and_unknown_errors_show_the_lines() {
        let a = analyze(Side::Server, "", "[1] [Server thread/INFO]: <Bob> java.lang.OutOfMemoryError\n[1] [Server thread/ERROR]: java.lang.IllegalStateException: odd thing", "");
        assert!(a.findings.is_empty(), "{a:?}");
        assert_eq!(a.key_lines.len(), 1);
        assert!(a.key_lines[0].contains("odd thing"));
        // Server-only rules do not fire for the game.
        assert!(analyze(Side::Game, "", "Address already in use", "").findings.is_empty());
    }

    #[test]
    fn only_chat_lines_are_dropped() {
        let text = [
            "[1] [Server thread/INFO]: <Bob> hello",
            "[1] [Server thread/INFO]: [Not Secure] <Bob> hello",
            "[1] [Server thread/INFO]: * Bob waves",
            "[1] [Server thread/INFO]: [Server] announcement",
            "[12:00:00] [Render thread/INFO]: [CHAT] hi",
            "[1] [Server thread/ERROR]: Could not load mod",
            "Caused by: java.lang.NullPointerException",
        ]
        .join("\n");
        assert_eq!(lines(&text), vec!["[1] [Server thread/ERROR]: Could not load mod".to_string(), "Caused by: java.lang.NullPointerException".to_string()]);
    }
}
