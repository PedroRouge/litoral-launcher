use sysinfo::System;

/// Total physical RAM in MiB.
pub fn total_ram_mb() -> u64 {
    let mut sys = System::new();
    sys.refresh_memory();
    sys.total_memory() / (1024 * 1024)
}
