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
}

/// Split a user-provided flag string into arguments (whitespace separated).
pub fn parse_custom(s: &str) -> Vec<String> {
    s.split_whitespace().map(str::to_string).collect()
}

/// Build the JVM flag list: memory, GC preset, then custom flags.
/// Custom `-Xmx` / `-Xms` override the computed ones.
pub fn build_flags(ram_mb: u32, java_major: u32, preset: JvmPreset, custom: &[String]) -> Vec<String> {
    let ram_mb = ram_mb.max(512);
    let mut flags = Vec::new();

    if !custom.iter().any(|f| f.starts_with("-Xms")) {
        let xms = (ram_mb / 2).clamp(512, ram_mb);
        flags.push(format!("-Xms{xms}M"));
    }
    if !custom.iter().any(|f| f.starts_with("-Xmx")) {
        flags.push(format!("-Xmx{ram_mb}M"));
    }

    match preset {
        JvmPreset::Aikar => flags.extend(aikar(ram_mb)),
        JvmPreset::Zgc if java_major >= 21 => flags.extend(zgc(java_major)),
        JvmPreset::Zgc => flags.extend(aikar(ram_mb)),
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
    fn minimum_ram_floor() {
        let f = build_flags(100, 17, JvmPreset::None, &[]);
        assert!(f.contains(&"-Xmx512M".to_string()));
    }
}
