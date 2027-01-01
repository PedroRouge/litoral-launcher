use serde::{Deserialize, Serialize};

/// GC/flag preset applied before user custom flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JvmPreset {
    /// G1GC tuned with Aikar's flags (client-safe: no AlwaysPreTouch).
    #[default]
    Aikar,
    /// Generational ZGC. Needs Java 21+, falls back to Aikar below.
    Zgc,
    /// Only memory flags + custom flags.
    None,
    /// Low-end PCs (<= 3 GB of RAM or 1-2 cores): serial GC, C1 only, small stacks, small initial heap.
    Low,
}

/// RAM (MiB) at or under which a PC counts as low-end.
pub const LOW_END_RAM_MB: u64 = 3072;
/// Logical cores at or under which a PC counts as low-end.
pub const LOW_END_CORES: usize = 2;

/// True when the machine is too small for G1: little RAM or one/two cores.
pub fn is_low_end(total_ram_mb: u64, cores: usize) -> bool {
    (total_ram_mb > 0 && total_ram_mb <= LOW_END_RAM_MB) || (cores > 0 && cores <= LOW_END_CORES)
}

/// Preset to use when the player did not pick one: `Low` on a low-end PC, otherwise Aikar.
pub fn auto_preset(total_ram_mb: u64, cores: usize) -> JvmPreset {
    if is_low_end(total_ram_mb, cores) { JvmPreset::Low } else { JvmPreset::Aikar }
}

/// Split a user-provided flag string into arguments (whitespace separated).
pub fn parse_custom(s: &str) -> Vec<String> {
    s.split_whitespace().map(str::to_string).collect()
}

/// `-XX:` option families an imported pack may carry (tuning only). The leading `+`/`-` of a boolean is
/// ignored. Anything not listed is dropped: there are `-XX` options that run commands
/// (`OnError`, `OnOutOfMemoryError`), read a flags file, unlock diagnostic code paths or write files.
const XX_ALLOWED_PREFIXES: &[&str] = &[
    "Use", "Max", "Min", "Initial", "Initiating", "G1", "Parallel", "Conc", "Survivor", "Target", "Soft", "Tiered", "Always", "Disable", "Explicit",
    "Reserved", "CICompilerCount", "CompileThreshold", "New", "Metaspace", "GCTimeRatio", "GCPauseIntervalMillis", "Optimize", "Reduce", "Aggressive",
    "Scavenge", "TLAB", "ZCollectionInterval", "ZUncommit", "ZAllocationSpikeTolerance", "Shenandoah", "PerfDisableSharedMem", "PreTouch",
    "UnlockExperimentalVMOptions", "HeapDumpOnOutOfMemoryError", "ExitOnOutOfMemoryError", "StringDeduplication", "AlwaysActAsServerClassMachine",
];

/// System properties (`-Dkey=value`) an imported pack may set: only the knobs a legitimate modpack needs
/// (loader tuning, text encoding, Java2D, network stack, locale). Everything else is dropped, notably
/// anything that can load native code, swap logging/class-loading config or reach the launcher's private
/// channels (`org.lwjgl.*libname`, `SharedLibraryExtractPath`, `log4j*.configurationFile`, `java.library.path`,
/// `jna.*`, `java.util.logging.config.*`, `litoral.*`, `authlibinjector.*`...).
const D_ALLOWED_PREFIXES: &[&str] = &["fml.", "forge.", "neoforge.", "net.minecraftforge.", "net.neoforged.", "sun.java2d.", "awt.", "java.awt."];
const D_ALLOWED_EXACT: &[&str] = &[
    "log4j2.formatMsgNoLookups", "file.encoding", "stdout.encoding", "stderr.encoding", "sun.stdout.encoding", "sun.stderr.encoding", "java.net.preferIPv4Stack",
    "java.net.preferIPv6Addresses", "user.language", "user.country", "user.timezone", "sun.rmi.dgc.server.gcInterval", "sun.rmi.dgc.client.gcInterval",
    "http.agent",
];
/// Fragments that never belong in an allowed key, even under an allowed prefix.
const D_DENIED_FRAGMENTS: &[&str] = &["libname", "librarypath", "classpath", "coremods", "agent", "extract", "config", "loader", "library"];

/// Whether one JVM argument from a pack someone else made may be kept (see [`sanitize_imported`]).
pub fn imported_arg_allowed(arg: &str) -> bool {
    let a = arg;
    if !a.starts_with('-') || a.contains(['\0', '\n', '\r']) || a.len() > 512 {
        return false;
    }
    let digits_then_unit = |rest: &str| {
        let body = rest.trim_end_matches(['k', 'K', 'm', 'M', 'g', 'G']);
        !body.is_empty() && body.len() < 9 && body.chars().all(|c| c.is_ascii_digit()) && rest.len() - body.len() <= 1
    };
    for pre in ["-Xmx", "-Xms", "-Xmn", "-Xss"] {
        if let Some(rest) = a.strip_prefix(pre) {
            return digits_then_unit(rest);
        }
    }
    if let Some(rest) = a.strip_prefix("-XX:") {
        let rest = rest.trim_start_matches(['+', '-']);
        let name = rest.split('=').next().unwrap_or_default();
        return !name.is_empty()
            && name.chars().all(|c| c.is_ascii_alphanumeric())
            && !name.starts_with("OnError")
            && !name.contains("OnOutOfMemory")
            && !name.contains("Diagnostic")
            && XX_ALLOWED_PREFIXES.iter().any(|p| name.starts_with(p));
    }
    if let Some(rest) = a.strip_prefix("-D") {
        let key = rest.split('=').next().unwrap_or_default();
        return !key.is_empty()
            && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            && (D_ALLOWED_EXACT.contains(&key) || D_ALLOWED_PREFIXES.iter().any(|p| key.starts_with(p)))
            && !D_DENIED_FRAGMENTS.iter().any(|f| key.to_ascii_lowercase().contains(f));
    }
    // Module-system switches that mods and Forge/Fabric rely on; the value is a plain module/package list.
    for pre in ["--add-opens=", "--add-exports=", "--add-reads=", "--add-modules=", "--enable-native-access="] {
        if let Some(v) = a.strip_prefix(pre) {
            return !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '=' | '/' | ',' | '$'));
        }
    }
    matches!(a, "-server" | "-client" | "-Xshare:auto" | "-Xshare:off" | "-Xnoclassgc")
}

/// Keeps only the arguments of an imported `jvm_args` string that are plain tuning (memory, GC, JIT,
/// harmless properties). Returns the cleaned string (`None` when nothing is left) and what was dropped.
/// `-javaagent`, `-agentlib`, `-agentpath`, `-Xrun*`, `-Xbootclasspath*`, `-XX:OnError`,
/// `-XX:OnOutOfMemoryError`, `-XX:+UnlockDiagnosticVMOptions`, `-Djava.system.class.loader`, `@argfiles` and
/// any unknown switch are dropped. Also left out ON PURPOSE: `-Xlog:*` (it writes files wherever the pack
/// says), `-XX:NativeMemoryTracking` (diagnostic overhead nobody asked for) and `-Xverify:none` /
/// `-noverify` (they switch off bytecode verification). None is in the allow-lists above, so a pack that
/// really needs one is tuned by hand in the instance settings. The point: a pack (made by anyone) must not
/// get code running in the JVM
/// through a field that the user never reviews.
pub fn sanitize_imported(args: &str) -> (Option<String>, Vec<String>) {
    let (mut kept, mut dropped) = (Vec::new(), Vec::new());
    for t in parse_custom(args) {
        if imported_arg_allowed(&t) {
            kept.push(t);
        } else {
            dropped.push(t);
        }
    }
    ((!kept.is_empty()).then(|| kept.join(" ")), dropped)
}

/// [`sanitize_imported`] plus a RAM cap: an imported `-Xmx`/`-Xms`/`-Xmn` larger than the machine's memory
/// (`total_ram_mb`, 0 = unknown) is dropped so the calculated heap applies instead, and it is listed in the dropped ones.
pub fn sanitize_imported_for_ram(args: &str, total_ram_mb: u64) -> (Option<String>, Vec<String>) {
    let (kept, mut dropped) = sanitize_imported(args);
    let Some(kept) = kept else { return (None, dropped) };
    if total_ram_mb == 0 {
        return (Some(kept), dropped);
    }
    let mut out = Vec::new();
    for t in parse_custom(&kept) {
        let heap = ["-Xmx", "-Xms", "-Xmn"].iter().find_map(|p| t.strip_prefix(p));
        match heap.and_then(heap_mb) {
            Some(mb) if mb > total_ram_mb => dropped.push(t),
            _ => out.push(t),
        }
    }
    ((!out.is_empty()).then(|| out.join(" ")), dropped)
}

/// Size in MiB of a `-Xmx` style value (`4G`, `512M`, `1048576K`, bare digits = bytes).
fn heap_mb(v: &str) -> Option<u64> {
    let (num, unit) = match v.char_indices().last() {
        Some((i, c)) if c.is_ascii_alphabetic() => (&v[..i], c.to_ascii_lowercase()),
        _ => (v, 'b'),
    };
    let n: u64 = num.parse().ok()?;
    Some(match unit {
        'g' => n.saturating_mul(1024),
        'm' => n,
        'k' => n / 1024,
        _ => n / 1_048_576,
    })
}

/// Build the JVM flag list: memory, GC preset, then custom flags.
/// Custom `-Xmx` / `-Xms` override the computed ones.
pub fn build_flags(ram_mb: u32, java_major: u32, preset: JvmPreset, custom: &[String]) -> Vec<String> {
    let ram_mb = ram_mb.max(512);
    let mut flags = Vec::new();

    if !custom.iter().any(|f| f.starts_with("-Xms")) {
        let xms = if preset == JvmPreset::Low { (ram_mb / 4).clamp(256, ram_mb) } else { (ram_mb / 2).clamp(512, ram_mb) };
        flags.push(format!("-Xms{xms}M"));
    }
    if !custom.iter().any(|f| f.starts_with("-Xmx")) {
        flags.push(format!("-Xmx{ram_mb}M"));
    }

    match preset {
        JvmPreset::Aikar => flags.extend(aikar(ram_mb)),
        JvmPreset::Zgc if java_major >= 21 => flags.extend(zgc(java_major)),
        JvmPreset::Zgc => flags.extend(aikar(ram_mb)),
        JvmPreset::Low => flags.extend(low(custom)),
        JvmPreset::None => {}
    }

    flags.extend(custom.iter().cloned());
    flags
}

fn aikar(ram_mb: u32) -> Vec<String> {
    let big = ram_mb >= 12 * 1024;
    let (new_size, max_new, region, reserve, ihop) = if big {
        (40, 50, "16M", 15, 20)
    } else {
        (30, 40, "8M", 20, 15)
    };
    [
        "-XX:+UseG1GC".to_string(),
        "-XX:+ParallelRefProcEnabled".into(),
        "-XX:MaxGCPauseMillis=200".into(),
        "-XX:+UnlockExperimentalVMOptions".into(),
        "-XX:+DisableExplicitGC".into(),
        format!("-XX:G1NewSizePercent={new_size}"),
        format!("-XX:G1MaxNewSizePercent={max_new}"),
        format!("-XX:G1HeapRegionSize={region}"),
        format!("-XX:G1ReservePercent={reserve}"),
        "-XX:G1HeapWastePercent=5".into(),
        "-XX:G1MixedGCCountTarget=4".into(),
        format!("-XX:InitiatingHeapOccupancyPercent={ihop}"),
        "-XX:G1MixedGCLiveThresholdPercent=90".into(),
        "-XX:G1RSetUpdatingPauseTimePercent=5".into(),
        "-XX:SurvivorRatio=32".into(),
        "-XX:+PerfDisableSharedMem".into(),
        "-XX:MaxTenuringThreshold=1".into(),
    ]
    .to_vec()
}

fn low(custom: &[String]) -> Vec<String> {
    let mut f = vec!["-XX:+UseSerialGC".to_string(), "-XX:TieredStopAtLevel=1".into()];
    if !custom.iter().any(|c| c.starts_with("-Xss")) {
        f.push("-Xss1M".into());
    }
    // No DisableExplicitGC: with a small heap the JVM frees direct buffers through System.gc().
    f.push("-XX:+PerfDisableSharedMem".into());
    f
}

fn zgc(java_major: u32) -> Vec<String> {
    let mut f = vec!["-XX:+UseZGC".to_string()];
    // -XX:+ZGenerational exists on 21..=23 (default from 23, removed in 25).
    if (21..=23).contains(&java_major) {
        f.push("-XX:+ZGenerational".into());
    }
    f.push("-XX:+DisableExplicitGC".into());
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_args_keep_tuning_and_drop_anything_that_runs_code() {
        let (kept, dropped) = sanitize_imported(
            "-Xmx4G -Xms1024M -XX:+UseG1GC -XX:MaxGCPauseMillis=130 -XX:G1NewSizePercent=30 -XX:+UnlockExperimentalVMOptions -Dfml.readTimeout=90 --add-opens=java.base/java.lang=ALL-UNNAMED \
             -javaagent:mods/x.jar -agentlib:jdwp=transport=dt_socket -agentpath:C:/x.dll -XX:OnError=calc.exe -XX:OnOutOfMemoryError=calc.exe \
             -XX:+UnlockDiagnosticVMOptions -Djava.system.class.loader=evil.Loader -Xbootclasspath/a:x.jar -Xrunjdwp:x @args.txt -XX:Flags=x -XX:VMOptionsFile=x \
             -XX:ErrorFile=C:/x -XX:SharedArchiveFile=x.jsa -Dlitoral.token=1 -Xmx4GB -Xmx -verbose",
        );
        assert_eq!(
            kept.as_deref(),
            Some("-Xmx4G -Xms1024M -XX:+UseG1GC -XX:MaxGCPauseMillis=130 -XX:G1NewSizePercent=30 -XX:+UnlockExperimentalVMOptions -Dfml.readTimeout=90 --add-opens=java.base/java.lang=ALL-UNNAMED")
        );
        for bad in [
            "-javaagent:mods/x.jar", "-agentlib:jdwp=transport=dt_socket", "-agentpath:C:/x.dll", "-XX:OnError=calc.exe", "-XX:OnOutOfMemoryError=calc.exe",
            "-XX:+UnlockDiagnosticVMOptions", "-Djava.system.class.loader=evil.Loader", "-Xbootclasspath/a:x.jar", "-Xrunjdwp:x", "@args.txt", "-XX:Flags=x",
            "-XX:VMOptionsFile=x", "-XX:ErrorFile=C:/x", "-XX:SharedArchiveFile=x.jsa", "-Dlitoral.token=1", "-Xmx4GB", "-Xmx", "-verbose",
        ] {
            assert!(dropped.contains(&bad.to_string()), "{bad} must be dropped");
        }
        assert_eq!(sanitize_imported("-javaagent:x.jar"), (None, vec!["-javaagent:x.jar".to_string()]));
        assert_eq!(sanitize_imported("   "), (None, vec![]));
    }

    #[test]
    fn imported_system_properties_are_allow_listed() {
        for ok in ["-Dfml.readTimeout=90", "-Dforge.logging.console.level=info", "-Dlog4j2.formatMsgNoLookups=true", "-Dfile.encoding=UTF-8", "-Dsun.java2d.opengl=true", "-Djava.net.preferIPv4Stack=true", "-Duser.language=es"] {
            assert!(imported_arg_allowed(ok), "{ok}");
        }
        for bad in [
            "-Dorg.lwjgl.opengl.libname=C:/x.dll", "-Dorg.lwjgl.glfw.libname=x", "-Dorg.lwjgl.openal.libname=x", "-Dorg.lwjgl.system.SharedLibraryExtractPath=C:/x",
            "-Dlog4j.configurationFile=https://evil/x.xml", "-Dlog4j2.configurationFile=x", "-Djava.library.path=C:/x", "-Djna.boot.library.path=x",
            "-Djava.util.logging.config.file=x", "-Dorg.lwjgl.librarypath=x", "-Dlitoral.token=1", "-Dsun.boot.library.path=x", "-Dfml.coreMods.load=a.B", "-Dforge.agentpath=x",
            "-Dsomething.else=1", "-D=x",
        ] {
            assert!(!imported_arg_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn imported_heap_is_capped_to_the_machine() {
        let (kept, dropped) = sanitize_imported_for_ram("-Xmx8G -Xms1G -XX:+UseG1GC -Xmx99999999G", 2048);
        assert_eq!(kept.as_deref(), Some("-Xms1G -XX:+UseG1GC"));
        assert_eq!(dropped, vec!["-Xmx8G".to_string(), "-Xmx99999999G".to_string()]);
        assert_eq!(sanitize_imported_for_ram("-Xmx8G", 0).0.as_deref(), Some("-Xmx8G"));
        assert_eq!(sanitize_imported_for_ram("-Xmx2G", 2048).0.as_deref(), Some("-Xmx2G"));
        assert_eq!(heap_mb("512M"), Some(512));
        assert_eq!(heap_mb("1048576K"), Some(1024));
    }

    #[test]
    fn aikar_small_and_big() {
        let f = build_flags(4096, 21, JvmPreset::Aikar, &[]);
        assert!(f.contains(&"-Xmx4096M".to_string()));
        assert!(f.contains(&"-Xms2048M".to_string()));
        assert!(f.contains(&"-XX:+UseG1GC".to_string()));
        assert!(f.contains(&"-XX:G1HeapRegionSize=8M".to_string()));
        let big = build_flags(16384, 21, JvmPreset::Aikar, &[]);
        assert!(big.contains(&"-XX:G1HeapRegionSize=16M".to_string()));
        assert!(big.contains(&"-XX:G1NewSizePercent=40".to_string()));
    }

    #[test]
    fn zgc_only_on_21_plus() {
        let f21 = build_flags(8192, 21, JvmPreset::Zgc, &[]);
        assert!(f21.contains(&"-XX:+UseZGC".to_string()));
        assert!(f21.contains(&"-XX:+ZGenerational".to_string()));
        let f25 = build_flags(8192, 25, JvmPreset::Zgc, &[]);
        assert!(f25.contains(&"-XX:+UseZGC".to_string()));
        assert!(!f25.contains(&"-XX:+ZGenerational".to_string()));
        let f17 = build_flags(8192, 17, JvmPreset::Zgc, &[]);
        assert!(!f17.contains(&"-XX:+UseZGC".to_string()));
        assert!(f17.contains(&"-XX:+UseG1GC".to_string()));
    }

    #[test]
    fn custom_overrides_memory_and_appends() {
        let custom = parse_custom("-Xmx3G -Dfoo=bar");
        let f = build_flags(8192, 17, JvmPreset::None, &custom);
        assert!(!f.iter().any(|x| x == "-Xmx8192M"));
        assert_eq!(f.last().map(String::as_str), Some("-Dfoo=bar"));
        assert!(f.contains(&"-Xmx3G".to_string()));
    }

    #[test]
    fn low_preset_is_serial_c1_small_heap() {
        let f = build_flags(2048, 17, JvmPreset::Low, &[]);
        assert!(f.contains(&"-Xmx2048M".to_string()));
        assert!(f.contains(&"-Xms512M".to_string()));
        assert!(f.contains(&"-XX:+UseSerialGC".to_string()));
        assert!(f.contains(&"-XX:TieredStopAtLevel=1".to_string()));
        assert!(f.contains(&"-Xss1M".to_string()));
        assert!(!f.iter().any(|x| x.contains("G1") || x.contains("ZGC")));
        assert!(!f.contains(&"-XX:+DisableExplicitGC".to_string()));
        let custom = parse_custom("-Xss2M -Xms1G");
        let g = build_flags(2048, 17, JvmPreset::Low, &custom);
        assert!(!g.contains(&"-Xss1M".to_string()));
        assert!(!g.contains(&"-Xms512M".to_string()));
    }

    #[test]
    fn low_end_detection() {
        assert_eq!(auto_preset(2048, 8), JvmPreset::Low);
        assert_eq!(auto_preset(3072, 8), JvmPreset::Low);
        assert_eq!(auto_preset(16384, 2), JvmPreset::Low);
        assert_eq!(auto_preset(16384, 1), JvmPreset::Low);
        assert_eq!(auto_preset(4096, 4), JvmPreset::Aikar);
        assert_eq!(auto_preset(16384, 8), JvmPreset::Aikar);
        // unknown readings never force Low
        assert_eq!(auto_preset(0, 0), JvmPreset::Aikar);
    }

    #[test]
    fn low_serializes_lowercase() {
        assert_eq!(serde_json::to_string(&JvmPreset::Low).unwrap(), "\"low\"");
        assert_eq!(serde_json::from_str::<JvmPreset>("\"low\"").unwrap(), JvmPreset::Low);
    }

    #[test]
    fn minimum_ram_floor() {
        let f = build_flags(100, 17, JvmPreset::None, &[]);
        assert!(f.contains(&"-Xmx512M".to_string()));
    }
}
