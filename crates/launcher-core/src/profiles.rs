//! Performance profiles: pick memory and a GC preset from the PC's RAM and how heavy the instance is.

use serde::{Deserialize, Serialize};

use crate::jvm_flags::JvmPreset;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PerfProfile {
    /// Leaves RAM for the rest of the PC.
    Light,
    Balanced,
    /// Everything the game can use without starving the system.
    Max,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Recommendation {
    pub profile: PerfProfile,
    pub ram_mb: u32,
    pub preset: JvmPreset,
}

/// Memory an instance needs to run comfortably, by how many mods it loads.
fn base_mb(mod_count: u32) -> u32 {
    match mod_count {
        0 => 3072,
        1..=49 => 4096,
        50..=149 => 6144,
        150..=299 => 8192,
        // Kitchen-sink packs (ATM10 and the like).
        _ => 12288,
    }
}

/// `java_major` is the Java the instance will run on (ZGC needs 21+).
pub fn recommend(profile: PerfProfile, total_ram_mb: u64, mod_count: u32, java_major: u32) -> Recommendation {
    let total = total_ram_mb.min(u64::from(u32::MAX)) as u32;
    let small = total <= 4096;
    // Never take more than what leaves 3 GB (or a third of small PCs) for Windows and everything else.
    // PCs up to 4 GB keep half of the RAM (at least 1 GB) for the system.
    let ceiling = if small {
        total.saturating_sub((total / 2).max(1024))
    } else {
        total.saturating_sub(total / 3).min(total.saturating_sub(3072)).min(32 * 1024)
    };
    let floor = if small { 1024 } else { 2048 };
    let ceiling = ceiling.max(floor);
    // Under 4 GB even a light pack must not ask for more than 2 GB.
    let base = if total < 4096 { base_mb(mod_count).min(2048) } else { base_mb(mod_count) };
    let want = match profile {
        PerfProfile::Light => base * 3 / 4,
        PerfProfile::Balanced => base,
        PerfProfile::Max => base * 3 / 2,
    };
    let ram_mb = (want.clamp(floor, ceiling) / 256) * 256;
    let preset = if profile == PerfProfile::Max && java_major >= 21 { JvmPreset::Zgc } else { JvmPreset::Aikar };
    Recommendation { profile, ram_mb, preset }
}

pub fn recommend_all(total_ram_mb: u64, mod_count: u32, java_major: u32) -> Vec<Recommendation> {
    [PerfProfile::Light, PerfProfile::Balanced, PerfProfile::Max].into_iter().map(|p| recommend(p, total_ram_mb, mod_count, java_major)).collect()
}

/// Java a Minecraft version runs on, enough to decide whether ZGC is on the table.
pub fn java_major_for(mc_version: &str) -> u32 {
    let mut it = mc_version.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    let (_, minor, patch) = (it.next(), it.next().unwrap_or(0), it.next().unwrap_or(0));
    if minor > 20 || (minor == 20 && patch >= 5) {
        21
    } else if minor >= 18 {
        17
    } else if minor == 17 {
        16
    } else {
        8
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_scale_with_mods_and_never_starve_the_pc() {
        let l = recommend(PerfProfile::Light, 16 * 1024, 100, 21);
        let b = recommend(PerfProfile::Balanced, 16 * 1024, 100, 21);
        let m = recommend(PerfProfile::Max, 16 * 1024, 100, 21);
        assert!(l.ram_mb < b.ram_mb && b.ram_mb < m.ram_mb, "{l:?} {b:?} {m:?}");
        assert_eq!((l.ram_mb, b.ram_mb, m.ram_mb), (4608, 6144, 9216));
        assert_eq!(m.preset, JvmPreset::Zgc);
        assert_eq!(b.preset, JvmPreset::Aikar);
        // 8 GB PC with a huge pack: leave room for the system
        let tight = recommend(PerfProfile::Max, 8 * 1024, 300, 21);
        assert!(tight.ram_mb <= 5120, "{tight:?}");
        // 4 GB PC still gets a playable minimum
        assert_eq!(recommend(PerfProfile::Light, 4 * 1024, 0, 17).ram_mb, 2048);
        // old Java never gets ZGC
        assert_eq!(recommend(PerfProfile::Max, 32 * 1024, 20, 17).preset, JvmPreset::Aikar);
        assert_eq!(recommend_all(16 * 1024, 0, 21).len(), 3);
    }

    #[test]
    fn low_ram_pcs_keep_half_for_the_system() {
        let all = |gb: u64| -> Vec<u32> { recommend_all(gb * 1024, 50, 17).iter().map(|r| r.ram_mb).collect() };
        // 2 GB: never the whole RAM
        assert_eq!(all(2), vec![1024, 1024, 1024]);
        // 3 GB: ceiling 1536 (total - max(1536, 1024) = 1536)
        assert_eq!(all(3), vec![1536, 1536, 1536]);
        // 4 GB: ceiling 2048
        assert_eq!(all(4), vec![2048, 2048, 2048]);
        // 8 GB and 16 GB: unchanged
        assert_eq!(all(8), vec![4608, 5120, 5120]);
        assert_eq!(all(16), vec![4608, 6144, 9216]);
        // 2 GB PC with no mods: still well under the total
        assert!(recommend(PerfProfile::Max, 2048, 0, 21).ram_mb <= 1024);
    }

    #[test]
    fn java_for_version() {
        assert_eq!(java_major_for("1.21.1"), 21);
        assert_eq!(java_major_for("1.20.5"), 21);
        assert_eq!(java_major_for("1.20.1"), 17);
        assert_eq!(java_major_for("1.18.2"), 17);
        assert_eq!(java_major_for("1.16.5"), 8);
    }
}
